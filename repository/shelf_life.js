const logger = require("../utils/logger");

/**
 * Item shelf life (one current value per item). Reads the item master;
 * writes only item_shelf_life.
 */
const SELECT = `
  s.id, s.item_code, s.item_name, s.capture_mode, s.scanned_barcode,
  s.source, s.shelf_life_value, s.shelf_life_unit, s.shelf_life_days, s.date_precision,
  DATE_FORMAT(s.mfg_date, '%Y-%m-%d') AS mfg_date,
  DATE_FORMAT(s.expiry_date, '%Y-%m-%d') AS expiry_date,
  s.outlet_id, o.outlet_name,
  s.created_by, ce.employee_name AS created_by_name,
  s.updated_by, ue.employee_name AS updated_by_name,
  DATE_FORMAT(s.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
  DATE_FORMAT(s.updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at,
  b.brand_name, pdm.cid AS supplier_code, pdm.mdm_dist_name AS supplier_name`;

const FROM = `
  FROM item_shelf_life s
  LEFT JOIN product_table p ON p.product_id = s.item_code
  LEFT JOIN brands b ON b.brand_id = p.brand_id
  LEFT JOIN product_distributor_master pdm ON pdm.cid = p.distributor_id
  LEFT JOIN outlets o ON o.outlet_id = s.outlet_id
  LEFT JOIN new_employee ce ON ce.employee_id = s.created_by
  LEFT JOIN new_employee ue ON ue.employee_id = s.updated_by`;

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
      "outlet_id", "created_by", "updated_by",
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
             outlet_id = COALESCE(?, outlet_id), updated_by = ?
       WHERE id = ?`,
      [
        f.source, f.shelf_life_value, f.shelf_life_unit, f.shelf_life_days,
        f.date_precision || null, f.mfg_date || null, f.expiry_date || null,
        f.scanned_barcode || null, f.capture_mode || null, f.outlet_id || null, updatedBy, id,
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

  listSuppliers() {
    return this._query(
      `SELECT DISTINCT pdm.cid AS supplier_code, pdm.mdm_dist_name AS supplier_name
       FROM item_shelf_life s
       JOIN product_table p ON p.product_id = s.item_code
       JOIN product_distributor_master pdm ON pdm.cid = p.distributor_id
       ORDER BY pdm.mdm_dist_name`,
      [],
      "LIST_SUPPLIERS"
    );
  }
}

module.exports = (db) => new ShelfLifeRepository(db);
