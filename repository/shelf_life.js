const logger = require("../utils/logger");
const { ONE_BRAND, ONE_SUPPLIER, outletName, employeeName } = require("./expiry_log").SAFE_JOINS;

/**
 * Item shelf life (one current value per item). Reads the item master;
 * writes only item_shelf_life.
 */
const SELECT = `
  s.id, s.item_code, s.item_name, s.capture_mode, s.scanned_barcode,
  s.source, s.shelf_life_value, s.shelf_life_unit, s.shelf_life_days, s.date_precision,
  s.date_source, s.ai_call_id, s.net_qty, s.net_qty_unit,
  DATE_FORMAT(s.mfg_date, '%Y-%m-%d') AS mfg_date,
  DATE_FORMAT(s.expiry_date, '%Y-%m-%d') AS expiry_date,
  s.outlet_id, ${outletName("s.outlet_id")} AS outlet_name,
  s.created_by, ${employeeName("s.created_by")} AS created_by_name,
  s.updated_by, ${employeeName("s.updated_by")} AS updated_by_name,
  DATE_FORMAT(s.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
  DATE_FORMAT(s.updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at,
  b.brand_name, pdm.cid AS supplier_code, pdm.mdm_dist_name AS supplier_name`;

const FROM = `
  FROM item_shelf_life s
  LEFT JOIN product_table p ON p.product_id = s.item_code
  LEFT JOIN ${ONE_BRAND} b ON b.brand_id = p.brand_id
  LEFT JOIN ${ONE_SUPPLIER} pdm ON pdm.cid = p.distributor_id`;

const escapeLike = (t) => t.replace(/[\\%_]/g, (c) => `\\${c}`);

class ShelfLifeRepository {
  constructor(db) {
    this.db = db;
  }

  _query(sql, params, code) {
    return new Promise((resolve, reject) => {
      this.db.query(sql, params, (err, rows) => {
        if (err) {
          logger.Log({
            level: logger.LEVEL.ERROR,
            component: "REPOSITORY.SHELF_LIFE",
            code: `REPOSITORY.SHELF_LIFE.${code}`,
            description: err.toString(),
            category: "",
            ref: {},
          });
          return reject(err);
        }
        resolve(rows);
      });
    });
  }

  async getById(id) {
    const rows = await this._query(`SELECT ${SELECT} ${FROM} WHERE s.id = ?`, [id], "GET_BY_ID");
    return rows[0] || null;
  }

  /** The current entry for an item, or for a not-in-master name. */
  async findExisting({ item_code, item_name }) {
    const rows =
      item_code != null
        ? await this._query(`SELECT ${SELECT} ${FROM} WHERE s.item_code = ?`, [item_code], "FIND_ITEM")
        : await this._query(
            `SELECT ${SELECT} ${FROM} WHERE s.item_code IS NULL AND LOWER(s.item_name) = LOWER(?) ORDER BY s.id LIMIT 1`,
            [item_name],
            "FIND_NAME"
          );
    return rows[0] || null;
  }

  async insert(row) {
    const cols = [
      "item_code", "item_name", "capture_mode", "scanned_barcode", "source", "shelf_life_value",
      "shelf_life_unit", "shelf_life_days", "date_precision", "mfg_date", "expiry_date",
      "outlet_id", "created_by", "updated_by", "date_source", "ai_call_id", "net_qty", "net_qty_unit",
    ];
    const res = await this._query(
      `INSERT INTO item_shelf_life (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      cols.map((c) => (row[c] === undefined ? null : row[c])),
      "INSERT"
    );
    return res.insertId;
  }

  async update(id, f, updatedBy) {
    const res = await this._query(
      `UPDATE item_shelf_life
         SET source = ?, shelf_life_value = ?, shelf_life_unit = ?, shelf_life_days = ?,
             date_precision = ?, mfg_date = ?, expiry_date = ?,
             scanned_barcode = COALESCE(?, scanned_barcode), capture_mode = COALESCE(?, capture_mode),
             outlet_id = COALESCE(?, outlet_id), updated_by = ?,
             date_source = COALESCE(?, date_source), ai_call_id = IF(? IS NULL, ai_call_id, ?),
             net_qty = IF(? IS NULL, net_qty, ?), net_qty_unit = IF(? IS NULL, net_qty_unit, ?)
       WHERE id = ?`,
      [
        f.source, f.shelf_life_value, f.shelf_life_unit, f.shelf_life_days,
        f.date_precision || null, f.mfg_date || null, f.expiry_date || null,
        f.scanned_barcode || null, f.capture_mode || null, f.outlet_id || null, updatedBy,
        f.date_source || null, f.date_source || null, f.ai_call_id || null,
        f.net_qty || null, f.net_qty || null, f.net_qty ? f.net_qty_unit : null, f.net_qty ? f.net_qty_unit : null, id,
      ],
      "UPDATE"
    );
    return res.affectedRows;
  }

  /** filters: q (name / item code), supplier (code), notInMaster */
  list(filters = {}) {
    const where = [];
    const params = [];
    if (filters.supplier) {
      where.push("pdm.cid = ?");
      params.push(filters.supplier);
    }
    if (filters.notInMaster) where.push("s.item_code IS NULL");
    if (filters.q) {
      where.push("(LOWER(s.item_name) LIKE ? OR CAST(s.item_code AS CHAR) = ? OR s.scanned_barcode = ?)");
      const q = String(filters.q).trim();
      params.push(`%${escapeLike(q.toLowerCase())}%`, q, q);
    }
    return this._query(
      `SELECT ${SELECT} ${FROM} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY s.updated_at DESC, s.id DESC LIMIT 20000`,
      params,
      "LIST"
    );
  }

  /** One AI call (ai_call_log); the photo is never stored. */
  async insertAiCall(c) {
    const res = await this._query(
      `INSERT INTO ai_call_log (purpose, employee_id, model, input_tokens, output_tokens, cost_usd, latency_ms, result_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [c.purpose, c.employee_id, c.model, c.input_tokens, c.output_tokens, c.cost_usd, c.latency_ms, c.result_json],
      "INSERT_AI_CALL"
    );
    return res.insertId;
  }

  async getAiCall(id) {
    const rows = await this._query(
      "SELECT id, purpose, model, result_json FROM ai_call_log WHERE id = ?",
      [id],
      "GET_AI_CALL"
    );
    return rows[0] || null;
  }

  listSuppliers() {
    return this._query(
      `SELECT DISTINCT pdm.cid AS supplier_code, pdm.mdm_dist_name AS supplier_name
       FROM item_shelf_life s
       JOIN product_table p ON p.product_id = s.item_code
       JOIN ${ONE_SUPPLIER} pdm ON pdm.cid = p.distributor_id
       ORDER BY pdm.mdm_dist_name`,
      [],
      "LIST_SUPPLIERS"
    );
  }
}

module.exports = (db) => new ShelfLifeRepository(db);
