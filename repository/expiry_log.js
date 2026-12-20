const logger = require("../utils/logger");

/**
 * Expiry log storage. Reads the item master (product_table, brands, the
 * supplier master) and the latest batch MRP (offers_v3_batch_data, filled
 * by the daily RetailPilot stock pull); writes only expiry_log and
 * expiry_barcode.
 *
 * "Today" is always passed in (Asia/Kolkata), never CURDATE(): the
 * production database runs in UTC, where CURDATE() is still yesterday
 * until 5:30 in the morning.
 */

// The live master tables are not all keyed the way the migrations say (an
// old brands table had no primary key), so a plain join can repeat a row
// once per copy of the key. These forms give at most one row per key.
const ONE_BRAND = `(SELECT brand_id, MIN(brand_name) AS brand_name FROM brands GROUP BY brand_id)`;
const ONE_SUPPLIER = `(SELECT cid, MIN(mdm_dist_name) AS mdm_dist_name FROM product_distributor_master GROUP BY cid)`;
const outletName = (col) => `(SELECT MIN(outlet_name) FROM outlets WHERE outlet_id = ${col})`;
const employeeName = (col) => `(SELECT MIN(employee_name) FROM new_employee WHERE employee_id = ${col})`;

const ITEM_SELECT = `
  p.product_id, p.de_name, p.de_display_name, p.measure, p.measure_in,
  b.brand_name, pdm.cid AS supplier_code, pdm.mdm_dist_name AS supplier_name,
  (SELECT image_url FROM product_images WHERE product_id = p.product_id ORDER BY priority ASC, image_id ASC LIMIT 1) AS image_url`;

const ITEM_FROM = `
  FROM product_table p
  LEFT JOIN ${ONE_BRAND} b ON b.brand_id = p.brand_id
  LEFT JOIN ${ONE_SUPPLIER} pdm ON pdm.cid = p.distributor_id`;

// Latest batch MRP: this outlet's first, else any outlet's.
const MASTER_MRP = `(SELECT bd.mrp FROM offers_v3_batch_data bd
     WHERE bd.item_code = e.item_code AND bd.mrp > 0
     ORDER BY (bd.outlet_id = e.outlet_id) DESC, bd.price_uploaded_at DESC LIMIT 1)`;

// Purchase return (RetailPilot copy, item_return_flag): 1, 0, or NULL when
// RetailPilot has no value. Shelf life: the item's Shelf Life capture.
const RETURN_ALLOWED = (col) => `(SELECT MIN(rf.return_allowed) FROM item_return_flag rf WHERE rf.product_id = ${col})`;
const ITEM_SHELF_LIFE = (col, field) => `(SELECT MIN(sl.${field}) FROM item_shelf_life sl WHERE sl.item_code = ${col})`;

const LOG_SELECT = `
  e.id, e.outlet_id, e.outlet_code, ${outletName("e.outlet_id")} AS outlet_name, e.item_code, e.item_name,
  e.capture_mode, e.match_source, e.scanned_barcode, e.mrp,
  DATE_FORMAT(e.mfg_date, '%Y-%m-%d') AS mfg_date,
  DATE_FORMAT(e.expiry_date, '%Y-%m-%d') AS expiry_date,
  e.date_precision, e.shelf_life_days, e.batch_no, e.qty, e.status,
  e.photo_front_url, e.photo_label_url,
  e.created_by, ${employeeName("e.created_by")} AS created_by_name,
  e.updated_by, ${employeeName("e.updated_by")} AS updated_by_name,
  DATE_FORMAT(e.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
  DATE_FORMAT(e.updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at,
  b.brand_name, pdm.cid AS supplier_code, pdm.mdm_dist_name AS supplier_name,
  CASE WHEN e.expiry_date IS NULL THEN NULL ELSE DATEDIFF(e.expiry_date, ?) END AS days_left,
  ${MASTER_MRP} AS master_mrp,
  ROUND(e.qty * COALESCE(e.mrp, ${MASTER_MRP}), 2) AS value_at_mrp,
  ${RETURN_ALLOWED("e.item_code")} AS return_allowed,
  ${ITEM_SHELF_LIFE("e.item_code", "shelf_life_value")} AS item_shelf_life_value,
  ${ITEM_SHELF_LIFE("e.item_code", "shelf_life_unit")} AS item_shelf_life_unit,
  ${ITEM_SHELF_LIFE("e.item_code", "shelf_life_days")} AS item_shelf_life_days`;

const LOG_FROM = `
  FROM expiry_log e
  LEFT JOIN product_table p ON p.product_id = e.item_code
  LEFT JOIN ${ONE_BRAND} b ON b.brand_id = p.brand_id
  LEFT JOIN ${ONE_SUPPLIER} pdm ON pdm.cid = p.distributor_id`;

const escapeLike = (t) => t.replace(/[\\%_]/g, (c) => `\\${c}`);
const marks = (n) => new Array(n).fill("?").join(", ");

class ExpiryLogRepository {
  constructor(db) {
    this.db = db;
  }

  _query(sql, params, code) {
    return new Promise((resolve, reject) => {
      this.db.query(sql, params, (err, rows) => {
        if (err) {
          logger.Log({
            level: logger.LEVEL.ERROR,
            component: "REPOSITORY.EXPIRY_LOG",
            code: `REPOSITORY.EXPIRY_LOG.${code}`,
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

  /**
   * Run fn while holding a MySQL named lock, so two saves of the same entry
   * (a double tap, a retried request, two phones) cannot both pass the
   * duplicate check and insert. The lock is per connection: it is taken and
   * released on one pooled connection; fn's own queries may use any.
   */
  async withLock(name, fn, timeoutSeconds = 10) {
    if (typeof this.db.getConnection !== "function") return fn();
    const conn = await new Promise((resolve, reject) =>
      this.db.getConnection((err, c) => (err ? reject(err) : resolve(c)))
    );
    const q = (sql, params) =>
      new Promise((resolve, reject) => conn.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
    try {
      const got = await q("SELECT GET_LOCK(?, ?) AS ok", [name, timeoutSeconds]);
      if (!got[0] || Number(got[0].ok) !== 1) {
        throw Object.assign(new Error("Another save of this item is in progress. Try again."), { status: 409 });
      }
      try {
        return await fn();
      } finally {
        await q("SELECT RELEASE_LOCK(?)", [name]).catch(() => {});
      }
    } finally {
      conn.release();
    }
  }

  async getOutlet(outletId) {
    const rows = await this._query(
      `SELECT outlet_id, outlet_code, outlet_name FROM outlets WHERE outlet_id = ?`,
      [outletId],
      "GET_OUTLET"
    );
    return rows[0] || null;
  }

  async getItem(productId) {
    const rows = await this._query(
      `SELECT ${ITEM_SELECT} ${ITEM_FROM} WHERE p.product_id = ?`,
      [productId],
      "GET_ITEM"
    );
    return rows[0] || null;
  }

  /** Items whose barcode is one of `codes` (a barcode can be on more than one article). */
  async findItemsByBarcode(codes) {
    if (!codes.length) return [];
    return this._query(
      `SELECT DISTINCT ${ITEM_SELECT}, x.barcode
       FROM expiry_barcode x
       JOIN product_table p ON p.product_id = x.product_id
       LEFT JOIN ${ONE_BRAND} b ON b.brand_id = p.brand_id
       LEFT JOIN ${ONE_SUPPLIER} pdm ON pdm.cid = p.distributor_id
       WHERE x.barcode IN (${marks(codes.length)})
       ORDER BY p.product_id`,
      codes,
      "FIND_BY_BARCODE"
    );
  }

  /**
   * Item master rows containing the most of `terms` in name / brand / id,
   * best first. Substring match, so "aashir atta" finds
   * "AASHIRVAAD ATTA 5KG".
   */
  async searchItems(terms, limit) {
    if (!terms.length) return [];
    const hay = "LOWER(CONCAT_WS(' ', p.product_id, p.de_name, p.de_display_name, b.brand_name))";
    const likes = terms.map((t) => `%${escapeLike(t)}%`);
    const score = likes.map(() => `(${hay} LIKE ?)`).join(" + ");
    const ids = await this._query(
      `SELECT c.product_id FROM (
         SELECT p.product_id, (${score}) AS score, (p.retailpilot_article_id IS NOT NULL) AS is_live
         FROM product_table p
         LEFT JOIN ${ONE_BRAND} b ON b.brand_id = p.brand_id
       ) c
       WHERE c.score > 0
       ORDER BY c.score DESC, c.is_live DESC, c.product_id DESC
       LIMIT ?`,
      [...likes, limit],
      "SEARCH_ITEMS"
    );
    if (!ids.length) return [];
    const order = ids.map((r) => r.product_id);
    const rows = await this._query(
      `SELECT ${ITEM_SELECT} ${ITEM_FROM} WHERE p.product_id IN (${marks(order.length)})`,
      order,
      "SEARCH_ITEMS_DETAIL"
    );
    const byId = new Map(rows.map((r) => [r.product_id, r]));
    return order.map((id) => byId.get(id)).filter(Boolean);
  }

  /**
   * Latest known MRP per item: this outlet's most recently priced batch,
   * else any outlet's. Map<product_id, mrp>.
   */
  async latestMrp(productIds, outletId) {
    const out = new Map();
    if (!productIds.length) return out;
    const rows = await this._query(
      `SELECT item_code, outlet_id, mrp FROM offers_v3_batch_data
       WHERE item_code IN (${marks(productIds.length)}) AND mrp IS NOT NULL AND mrp > 0
       ORDER BY (outlet_id = ?) DESC, price_uploaded_at DESC`,
      [...productIds, outletId || 0],
      "LATEST_MRP"
    );
    rows.forEach((r) => {
      if (!out.has(r.item_code)) out.set(r.item_code, Number(r.mrp));
    });
    return out;
  }

  /**
   * The open entry this one would duplicate: same outlet, item (or, for a
   * not-in-master entry, the same typed name), expiry date, and batch when
   * one is given.
   */
  async findOpenDuplicate({ outlet_id, item_code, item_name, expiry_date, batch_no }, today) {
    const params = [today, outlet_id];
    let sql = `SELECT ${LOG_SELECT} ${LOG_FROM}
      WHERE e.status = 'open' AND e.outlet_id = ?`;
    if (item_code != null) {
      sql += ` AND e.item_code = ?`;
      params.push(item_code);
    } else {
      sql += ` AND e.item_code IS NULL AND LOWER(e.item_name) = LOWER(?)`;
      params.push(item_name);
    }
    sql += ` AND e.expiry_date <=> ?`;
    params.push(expiry_date);
    if (batch_no) {
      sql += ` AND e.batch_no = ?`;
      params.push(batch_no);
    }
    sql += ` ORDER BY e.id ASC LIMIT 1`;
    const rows = await this._query(sql, params, "FIND_DUPLICATE");
    return rows[0] || null;
  }

  async insert(row) {
    const cols = [
      "outlet_id", "outlet_code", "item_code", "item_name", "capture_mode", "match_source",
      "scanned_barcode", "mrp", "mfg_date", "expiry_date", "date_precision", "batch_no", "qty",
      "photo_front_url", "photo_label_url", "created_by", "updated_by",
    ];
    const res = await this._query(
      `INSERT INTO expiry_log (${cols.join(", ")}) VALUES (${marks(cols.length)})`,
      cols.map((c) => (row[c] === undefined ? null : row[c])),
      "INSERT"
    );
    return res.insertId;
  }

  async getById(id, today) {
    const rows = await this._query(`SELECT ${LOG_SELECT} ${LOG_FROM} WHERE e.id = ?`, [today, id], "GET_BY_ID");
    return rows[0] || null;
  }

  /** Only the named fields change; updated_by is always stamped. */
  async update(id, fields, updatedBy) {
    const allowed = ["qty", "status", "mrp", "mfg_date", "expiry_date", "date_precision", "batch_no"];
    const sets = [];
    const params = [];
    allowed.forEach((k) => {
      if (fields[k] !== undefined) {
        sets.push(`${k} = ?`);
        params.push(fields[k]);
      }
    });
    if (fields.addQty !== undefined) {
      sets.push("qty = qty + ?");
      params.push(fields.addQty);
    }
    if (!sets.length) return 0;
    sets.push("updated_by = ?");
    params.push(updatedBy, id);
    const res = await this._query(`UPDATE expiry_log SET ${sets.join(", ")} WHERE id = ?`, params, "UPDATE");
    return res.affectedRows;
  }

  /**
   * The log screen. filters: outletIds (null = every outlet), status,
   * maxDays (expiring within N days; past-expiry included), precision,
   * supplier (supplier code), notInMaster, q (name / item code).
   */
  async list(filters, today) {
    const where = [];
    const params = [today];
    if (Array.isArray(filters.outletIds)) {
      if (!filters.outletIds.length) return [];
      where.push(`e.outlet_id IN (${marks(filters.outletIds.length)})`);
      params.push(...filters.outletIds);
    }
    if (filters.status) {
      where.push("e.status = ?");
      params.push(filters.status);
    }
    if (filters.maxDays != null) {
      where.push("e.expiry_date IS NOT NULL AND DATEDIFF(e.expiry_date, ?) <= ?");
      params.push(today, filters.maxDays);
    }
    if (filters.precision) {
      where.push("e.date_precision = ?");
      params.push(filters.precision);
    }
    if (filters.supplier) {
      where.push("pdm.cid = ?");
      params.push(filters.supplier);
    }
    if (filters.notInMaster) where.push("e.item_code IS NULL");
    if (filters.returnFlag === "no") where.push(`${RETURN_ALLOWED("e.item_code")} = 0`);
    if (filters.returnFlag === "yes") where.push(`${RETURN_ALLOWED("e.item_code")} = 1`);
    if (filters.q) {
      where.push("(LOWER(e.item_name) LIKE ? OR CAST(e.item_code AS CHAR) = ?)");
      params.push(`%${escapeLike(String(filters.q).toLowerCase())}%`, String(filters.q).trim());
    }
    return this._query(
      `SELECT ${LOG_SELECT} ${LOG_FROM}
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY e.expiry_date IS NULL, e.expiry_date ASC, e.id DESC
       LIMIT 5000`,
      params,
      "LIST"
    );
  }

  /** Suppliers that appear in the log, for the filter. */
  listSuppliers() {
    return this._query(
      `SELECT DISTINCT pdm.cid AS supplier_code, pdm.mdm_dist_name AS supplier_name
       FROM expiry_log e
       JOIN product_table p ON p.product_id = e.item_code
       JOIN ${ONE_SUPPLIER} pdm ON pdm.cid = p.distributor_id
       ORDER BY pdm.mdm_dist_name`,
      [],
      "LIST_SUPPLIERS"
    );
  }

  // --- barcode copy ---

  async upsertBarcodes(rows, syncedAt) {
    for (let i = 0; i < rows.length; i += 1000) {
      const part = rows.slice(i, i + 1000);
      await this._query(
        `INSERT INTO expiry_barcode (barcode, product_id, synced_at)
         VALUES ${part.map(() => "(?, ?, ?)").join(", ")}
         ON DUPLICATE KEY UPDATE synced_at = VALUES(synced_at)`,
        part.flatMap((r) => [r.barcode, r.product_id, syncedAt]),
        "UPSERT_BARCODES"
      );
    }
  }

  /** Return flag and Shelf Life capture of these items: Map product_id -> facts. */
  async itemFacts(productIds) {
    const out = new Map();
    if (!productIds.length) return out;
    const ids = [...new Set(productIds.map(Number))];
    const [flags, lives] = await Promise.all([
      this._query(
        `SELECT product_id, return_allowed FROM item_return_flag WHERE product_id IN (${marks(ids.length)})`,
        ids,
        "RETURN_FLAGS"
      ),
      this._query(
        `SELECT item_code, shelf_life_value, shelf_life_unit, shelf_life_days FROM item_shelf_life WHERE item_code IN (${marks(ids.length)})`,
        ids,
        "SHELF_LIVES"
      ),
    ]);
    ids.forEach((id) => out.set(id, { return_allowed: null, shelf_life: null }));
    flags.forEach((r) => (out.get(Number(r.product_id)).return_allowed = Number(r.return_allowed)));
    lives.forEach((r) => {
      out.get(Number(r.item_code)).shelf_life = {
        value: r.shelf_life_value,
        unit: r.shelf_life_unit,
        days: r.shelf_life_days,
      };
    });
    return out;
  }

  async upsertReturnFlags(rows, syncedAt) {
    for (let i = 0; i < rows.length; i += 1000) {
      const part = rows.slice(i, i + 1000);
      await this._query(
        `INSERT INTO item_return_flag (product_id, return_allowed, synced_at)
         VALUES ${part.map(() => "(?, ?, ?)").join(", ")}
         ON DUPLICATE KEY UPDATE return_allowed = VALUES(return_allowed), synced_at = VALUES(synced_at)`,
        part.flatMap((r) => [r.product_id, r.return_allowed ? 1 : 0, syncedAt]),
        "UPSERT_RETURN_FLAGS"
      );
    }
  }

  async deleteReturnFlagsBefore(syncedAt) {
    const res = await this._query(`DELETE FROM item_return_flag WHERE synced_at < ?`, [syncedAt], "DELETE_RETURN_FLAGS");
    return res.affectedRows;
  }

  /** Which of these ids are in the item master. */
  async knownProductIds(ids) {
    const known = new Set();
    for (let i = 0; i < ids.length; i += 5000) {
      const part = ids.slice(i, i + 5000);
      const rows = await this._query(
        `SELECT product_id FROM product_table WHERE product_id IN (${marks(part.length)})`,
        part,
        "KNOWN_PRODUCTS"
      );
      rows.forEach((r) => known.add(Number(r.product_id)));
    }
    return known;
  }

  async deleteBarcodesBefore(syncedAt) {
    const res = await this._query(`DELETE FROM expiry_barcode WHERE synced_at < ?`, [syncedAt], "DELETE_BARCODES");
    return res.affectedRows;
  }
}

module.exports = (db) => new ExpiryLogRepository(db);
module.exports.SAFE_JOINS = { ONE_BRAND, ONE_SUPPLIER, outletName, employeeName };
