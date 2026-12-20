const E = require("../utils/expiry_log");

const UNITS = { days: 1, months: 30, years: 365 };
const fail = (status, message) => Object.assign(new Error(message), { status });

/** Shelf life in days: months count 30 days, years 365. */
function shelfLifeDays(value, unit) {
  const v = Number(value);
  if (!Number.isInteger(v) || v < 1 || !UNITS[unit]) return null;
  return v * UNITS[unit];
}

/**
 * Shelf life capture. Items are found with the expiry log's barcode lookup
 * and item master search (passed in as `items`).
 */
class ShelfLifeUsecase {
  constructor(repo, items) {
    this.repo = repo;
    this.items = items;
  }

  lookup(barcode, outletId) {
    return this.items.lookup(barcode, outletId);
  }

  search(q, mrp, outletId) {
    return this.items.search(q, mrp, outletId);
  }

  /**
   * body: item_code | item_name, capture_mode, scanned_barcode, value, unit,
   *       on_existing ("replace") + existing_id
   * Returns { existing } when the item already has a shelf life and the
   * caller has not said to replace it.
   */
  async save(body, outletId, employeeId) {
    const days = shelfLifeDays(body.value, body.unit);
    if (days == null) throw fail(400, "Enter the shelf life as a whole number of days, months or years");

    let itemCode = body.item_code != null ? Number(body.item_code) : null;
    let itemName = String(body.item_name || "").trim();
    if (itemCode != null) {
      const item = await this.items.repo.getItem(itemCode);
      if (!item) throw fail(400, "Item not in the item master");
      itemName = item.de_display_name || item.de_name || itemName;
    } else if (!itemName) {
      throw fail(400, "Enter the item name");
    }

    const row = {
      item_code: itemCode,
      item_name: itemName.slice(0, 200),
      capture_mode: body.capture_mode === "barcode" ? "barcode" : "manual",
      scanned_barcode: body.scanned_barcode ? E.normalizeBarcode(body.scanned_barcode) || null : null,
      shelf_life_value: Number(body.value),
      shelf_life_unit: body.unit,
      shelf_life_days: days,
      outlet_id: outletId || null,
      created_by: employeeId,
      updated_by: employeeId,
    };

    const existing = await this.repo.findExisting(row);
    if (existing) {
      if (body.on_existing !== "replace" || Number(body.existing_id) !== Number(existing.id)) {
        return { existing };
      }
      await this.repo.update(existing.id, row, employeeId);
      return { entry: await this.repo.getById(existing.id), replaced: true };
    }
    const id = await this.repo.insert(row);
    return { entry: await this.repo.getById(id) };
  }

  /** Correct the value from the list. */
  async patch(id, { value, unit }, employeeId) {
    const row = await this.repo.getById(id);
    if (!row) throw fail(404, "Entry not found");
    const days = shelfLifeDays(value, unit);
    if (days == null) throw fail(400, "Enter the shelf life as a whole number of days, months or years");
    await this.repo.update(id, { shelf_life_value: Number(value), shelf_life_unit: unit, shelf_life_days: days }, employeeId);
    return this.repo.getById(id);
  }

  list(filters) {
    return this.repo.list(filters);
  }

  listSuppliers() {
    return this.repo.listSuppliers();
  }
}

module.exports = (repo, items) => new ShelfLifeUsecase(repo, items);
module.exports.shelfLifeDays = shelfLifeDays;
module.exports.UNITS = Object.keys(UNITS);
