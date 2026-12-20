const E = require("../utils/expiry_log");
const { istToday } = require("../utils/istDate");

const fail = (status, message) => Object.assign(new Error(message), { status });

/**
 * Expiry log: scan lookup, item master search, save with the duplicate
 * rule, quantity / status changes, the log list.
 *
 * Outlet scoping is decided by the route (who may act for which outlet);
 * this layer is given the outlet and trusts it.
 */
class ExpiryLogUsecase {
  constructor(repo, config = {}) {
    this.repo = repo;
    this.config = config;
  }

  today() {
    return istToday();
  }

  async _withMrp(items, outletId) {
    const mrp = await this.repo.latestMrp(
      items.map((i) => i.product_id),
      outletId
    );
    const facts = typeof this.repo.itemFacts === "function" ? await this.repo.itemFacts(items.map((i) => i.product_id)) : new Map();
    return items.map((i) => {
      const f = facts.get(Number(i.product_id)) || {};
      return {
        ...i,
        mrp: mrp.has(i.product_id) ? mrp.get(i.product_id) : null,
        return_allowed: f.return_allowed == null ? null : f.return_allowed,
        shelf_life_days: f.shelf_life_days == null ? null : f.shelf_life_days,
      };
    });
  }

  /** Scan → item(s). 404 when the barcode is not in the copy. */
  async lookup(rawBarcode, outletId) {
    const code = E.normalizeBarcode(rawBarcode);
    if (!code) throw fail(400, "Not a barcode");
    const items = await this.repo.findItemsByBarcode(E.barcodeVariants(code));
    if (!items.length) throw fail(404, "Barcode not found in the item master");
    return { barcode: code, items: await this._withMrp(items, outletId) };
  }

  /** Name / brand / item code search; MRP (when given) puts matching prices first. */
  async search(q, mrp, outletId) {
    const terms = E.searchTerms(q);
    if (!terms.length) return [];
    let items = await this._withMrp(await this.repo.searchItems(terms, mrp ? 30 : 10), outletId);
    const want = Number(mrp);
    if (want > 0) {
      const near = (i) => i.mrp != null && Math.abs(i.mrp - want) <= want * 0.1;
      items = [...items.filter(near), ...items.filter((i) => !near(i))];
    }
    return items.slice(0, 10);
  }

  /**
   * Save one entry.
   * body: item_code | item_name, capture_mode, scanned_barcode, mrp,
   *       precision, expiry, mfg, batch_no, qty, photos,
   *       on_duplicate ("add" | "replace") + duplicate_id
   * Returns { duplicate } when an open entry already covers it and the
   * caller has not said what to do.
   */
  async save(body, outletId, employeeId) {
    const outlet = await this.repo.getOutlet(outletId);
    if (!outlet) throw fail(400, "Unknown outlet");

    const dates = E.resolveDates({ precision: body.precision, expiry: body.expiry, mfg: body.mfg });
    if (dates.error) throw fail(400, dates.error);

    let itemCode = body.item_code != null ? Number(body.item_code) : null;
    let itemName = (body.item_name || "").trim();
    let matchSource;
    if (itemCode != null) {
      const item = await this.repo.getItem(itemCode);
      if (!item) throw fail(400, "Item not in the item master");
      itemName = item.de_display_name || item.de_name || itemName;
      // "barcode" only when the scanned code really is this item's; a pick
      // from search after an unknown barcode is the staff's choice.
      matchSource = "staff_pick";
      const code = E.normalizeBarcode(body.scanned_barcode);
      if (code) {
        const hits = await this.repo.findItemsByBarcode(E.barcodeVariants(code));
        if (hits.some((h) => Number(h.product_id) === itemCode)) matchSource = "barcode";
      }
    } else {
      if (!itemName) throw fail(400, "Enter the item name");
      matchSource = "not_in_master";
    }

    const batch = (body.batch_no || "").trim() || null;
    const row = {
      outlet_id: outlet.outlet_id,
      outlet_code: outlet.outlet_code || String(outlet.outlet_id),
      item_code: itemCode,
      item_name: itemName.slice(0, 200),
      capture_mode: body.capture_mode,
      match_source: matchSource,
      scanned_barcode: body.scanned_barcode ? E.normalizeBarcode(body.scanned_barcode) : null,
      mrp: body.mrp != null && body.mrp !== "" ? Number(body.mrp) : null,
      mfg_date: dates.mfg_date,
      expiry_date: dates.expiry_date,
      date_precision: body.precision,
      batch_no: batch,
      qty: Number(body.qty),
      photo_front_url: body.photo_front_url || null,
      photo_label_url: body.photo_label_url || null,
      created_by: employeeId,
      updated_by: employeeId,
    };

    const today = this.today();
    // One save at a time per outlet + item + expiry: the check and the
    // insert must not interleave with another save of the same entry.
    const lockName = `expiry_log:${row.outlet_id}:${row.item_code != null ? row.item_code : row.item_name.toLowerCase()}:${row.expiry_date || "none"}`.slice(0, 64);
    const locked = typeof this.repo.withLock === "function" ? this.repo.withLock.bind(this.repo) : (_n, fn) => fn();
    return locked(lockName, async () => {
      const dup = await this.repo.findOpenDuplicate(row, today);
      if (dup) {
        if (!body.on_duplicate) return { duplicate: dup };
        if (Number(body.duplicate_id) !== Number(dup.id)) {
          // The entry changed between the warning and the answer: ask again.
          return { duplicate: dup };
        }
        const change =
          body.on_duplicate === "add"
            ? { addQty: row.qty }
            : {
                qty: row.qty,
                mrp: row.mrp != null ? row.mrp : undefined,
                mfg_date: row.mfg_date,
                date_precision: row.date_precision,
                batch_no: row.batch_no || undefined,
              };
        await this.repo.update(dup.id, change, employeeId);
        return { entry: await this.repo.getById(dup.id, today), merged: body.on_duplicate };
      }
      const id = await this.repo.insert(row);
      return { entry: await this.repo.getById(id, today) };
    });
  }

  get(id) {
    return this.repo.getById(id, this.today());
  }

  /** Quantity and / or status. */
  async patch(id, { qty, status }, employeeId) {
    const change = {};
    if (qty !== undefined) change.qty = Number(qty);
    if (status !== undefined) change.status = status;
    if (!Object.keys(change).length) throw fail(400, "Nothing to change");
    await this.repo.update(id, change, employeeId);
    return this.repo.getById(id, this.today());
  }

  list(filters) {
    return this.repo.list(filters, this.today());
  }

  listSuppliers() {
    return this.repo.listSuppliers();
  }
}

module.exports = (repo, config) => new ExpiryLogUsecase(repo, config);
