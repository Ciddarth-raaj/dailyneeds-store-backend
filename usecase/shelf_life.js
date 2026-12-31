const E = require("../utils/expiry_log");

const UNITS = { days: 1, months: 30, years: 365 };
const fail = (status, message) => Object.assign(new Error(message), { status });

/** Shelf life in days: months count 30 days, years 365. */
function shelfLifeDays(value, unit) {
  const v = Number(value);
  if (!Number.isInteger(v) || v < 1 || !UNITS[unit]) return null;
  return v * UNITS[unit];
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

/**
 * Shelf life from the MFG and expiry printed on the pack.
 *   precision "day":   both YYYY-MM-DD -> the days between them
 *   precision "month": both YYYY-MM    -> the months between them
 * Returns { value, unit, days, mfg_date, expiry_date } or { error }.
 */
function shelfLifeFromDates({ precision, mfg, expiry }) {
  const re = precision === "day" ? DAY_RE : precision === "month" ? MONTH_RE : null;
  if (!re) return { error: "Choose Date or Month only" };
  if (!re.test(String(mfg || "")) || !re.test(String(expiry || ""))) {
    return { error: precision === "day" ? "Enter both dates (YYYY-MM-DD)" : "Enter both months (YYYY-MM)" };
  }
  const d = E.resolveDates({ precision, expiry, mfg });
  if (d.error) return { error: d.error };
  if (precision === "day") {
    const days = Math.round((Date.parse(`${expiry}T00:00:00Z`) - Date.parse(`${mfg}T00:00:00Z`)) / 86400000);
    if (days < 1) return { error: "Expiry must be after MFG" };
    return { value: days, unit: "days", days, mfg_date: d.mfg_date, expiry_date: d.expiry_date };
  }
  const [y1, m1] = mfg.split("-").map(Number);
  const [y2, m2] = expiry.split("-").map(Number);
  const months = (y2 - y1) * 12 + (m2 - m1);
  if (months < 1) return { error: "Expiry month must be after the MFG month" };
  return { value: months, unit: "months", days: months * UNITS.months, mfg_date: d.mfg_date, expiry_date: d.expiry_date };
}

/**
 * Shelf life capture. Items are found with the expiry log's barcode lookup
 * and item master search (passed in as `items`).
 */
class ShelfLifeUsecase {
  /** reader: services/shelf_life_photo_reader (optional; photo reading off without it). */
  constructor(repo, items, reader = null) {
    this.repo = repo;
    this.items = items;
    this.reader = reader;
  }

  photoEnabled() {
    return Boolean(this.reader && this.reader.isConfigured());
  }

  /**
   * Read the date panel from one photo. Logs the call (tokens, cost, what was
   * read; never the photo) and returns the form to pre-fill, or form null when
   * no shelf life could be read. Saves nothing.
   */
  async readPhoto({ image, media_type }, outletId, employeeId) {
    if (!this.photoEnabled()) throw fail(503, "Photo reading is not set up on the server");
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); // IST
    const r = await this.reader.readDatePanel({ image, mediaType: media_type, today });
    const form = this.reader.toForm(r.reading, shelfLifeFromDates);
    const aiCallId = await this.repo.insertAiCall({
      purpose: "shelf_life",
      employee_id: employeeId || null,
      model: r.model,
      input_tokens: (r.usage && r.usage.input_tokens) || 0,
      output_tokens: (r.usage && r.usage.output_tokens) || 0,
      cost_usd: r.cost_usd,
      latency_ms: r.latency_ms,
      result_json: JSON.stringify({ reading: r.reading, form, outlet_id: outletId || null }),
    });
    return {
      ai_call_id: aiCallId,
      form,
      net_qty: r.reading.net_qty || null,
      confidence: r.reading.confidence,
      date_text: r.reading.date_text,
      photo_issue: r.reading.photo_issue || (form ? "" : "No shelf life found in the photo - retake it or type it"),
    };
  }

  /**
   * typed / ai_accepted / ai_corrected for a save that cites an AI reading:
   * accepted when the saved shelf life is what the AI form gave.
   */
  async dateSource(aiCallId, life) {
    if (!aiCallId) return { date_source: "typed", ai_call_id: null };
    const call = await this.repo.getAiCall(aiCallId);
    if (!call || call.purpose !== "shelf_life") return { date_source: "typed", ai_call_id: null };
    let form = null;
    try {
      form = JSON.parse(call.result_json || "{}").form;
    } catch (e) {
      form = null;
    }
    const ai = form ? this.resolve(form) : null;
    const same =
      ai && !ai.error && ai.source === life.source && ai.days === life.days &&
      (ai.mfg_date || null) === (life.mfg_date || null) && (ai.expiry_date || null) === (life.expiry_date || null);
    return { date_source: same ? "ai_accepted" : "ai_corrected", ai_call_id: Number(aiCallId) };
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
    const life = this.resolve(body);
    if (life.error) throw fail(400, life.error);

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
      ...(await this.dateSource(body.ai_call_id, life)),
      item_code: itemCode,
      item_name: itemName.slice(0, 200),
      capture_mode: body.capture_mode === "barcode" ? "barcode" : "manual",
      scanned_barcode: body.scanned_barcode ? E.normalizeBarcode(body.scanned_barcode) || null : null,
      // Net weight (g) or volume (ml) where the pack shows it; optional.
      net_qty: body.net_qty > 0 && body.net_qty_unit ? Number(body.net_qty) : null,
      net_qty_unit: body.net_qty > 0 && body.net_qty_unit ? body.net_qty_unit : null,
      source: life.source,
      shelf_life_value: life.value,
      shelf_life_unit: life.unit,
      shelf_life_days: life.days,
      date_precision: life.date_precision,
      mfg_date: life.mfg_date,
      expiry_date: life.expiry_date,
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

  /** body.source "best_before" (value, unit) or "dates" (precision, mfg, expiry). */
  resolve(body) {
    if (body.source === "dates") {
      const r = shelfLifeFromDates(body);
      if (r.error) return r;
      return { ...r, source: "dates", date_precision: body.precision };
    }
    const days = shelfLifeDays(body.value, body.unit);
    if (days == null) return { error: "Enter the shelf life as a whole number of days, months or years" };
    return { source: "best_before", value: Number(body.value), unit: body.unit, days, date_precision: null, mfg_date: null, expiry_date: null };
  }

  /** Correct the value from the list (same two ways as capture). */
  async patch(id, body, employeeId) {
    const row = await this.repo.getById(id);
    if (!row) throw fail(404, "Entry not found");
    const life = this.resolve(body);
    if (life.error) throw fail(400, life.error);
    await this.repo.update(
      id,
      {
        source: life.source,
        shelf_life_value: life.value,
        shelf_life_unit: life.unit,
        shelf_life_days: life.days,
        date_precision: life.date_precision,
        mfg_date: life.mfg_date,
        expiry_date: life.expiry_date,
      },
      employeeId
    );
    return this.repo.getById(id);
  }

  list(filters) {
    return this.repo.list(filters);
  }

  listSuppliers() {
    return this.repo.listSuppliers();
  }
}

module.exports = (repo, items, reader) => new ShelfLifeUsecase(repo, items, reader);
module.exports.shelfLifeDays = shelfLifeDays;
module.exports.shelfLifeFromDates = shelfLifeFromDates;
module.exports.UNITS = Object.keys(UNITS);
