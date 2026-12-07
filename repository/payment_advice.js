// repository/payment_advice.js
const { LOCKED_STATUSES, STATUS } = require("../constants/payment_advice");

/**
 * Storage for Supplier Payment Advice: the advice rows (which are also the
 * WhatsApp outbox) and the numbers the accounts team sets per ledger.
 *
 * Every write that moves a row's status names the status it expects to find,
 * so two passes (or a pass and a person) can never both act on one row.
 */

const SORTABLE = {
  bank_date: "a.bank_date",
  voucher_date: "a.voucher_date",
  amount: "a.amount",
  ledger_name: "a.ledger_name",
  status: "a.status",
  sent_at: "a.sent_at",
  payment_advice_id: "a.payment_advice_id",
};

class PaymentAdviceRepository {
  constructor(db) {
    this.db = db;
  }

  q(sql, params = [], conn) {
    return new Promise((resolve, reject) => {
      (conn || this.db).query(sql, params, (err, result) => (err ? reject(err) : resolve(result)));
    });
  }

  // ------------------------------------------------------------- contacts

  async getContact(ledgerName) {
    const rows = await this.q("SELECT * FROM payment_advice_contact WHERE ledger_name = ?", [ledgerName]);
    return rows[0] || null;
  }

  async getContacts(ledgerNames) {
    if (!ledgerNames.length) return new Map();
    const rows = await this.q("SELECT * FROM payment_advice_contact WHERE ledger_name IN (?)", [ledgerNames]);
    return new Map(rows.map((r) => [r.ledger_name, r]));
  }

  async upsertContact({ ledger_name, whatsapp, skip, updated_by }) {
    await this.q(
      `INSERT INTO payment_advice_contact (ledger_name, whatsapp, skip, updated_by)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE whatsapp = VALUES(whatsapp), skip = VALUES(skip), updated_by = VALUES(updated_by)`,
      [ledger_name, whatsapp, skip ? 1 : 0, updated_by]
    );
  }

  // --------------------------------------------------------------- ingest

  async findBySourceKeys(keys) {
    if (!keys.length) return new Map();
    const rows = await this.q(
      "SELECT payment_advice_id, source_key, status, force_send FROM payment_advice WHERE source_key IN (?)",
      [keys]
    );
    return new Map(rows.map((r) => [r.source_key, r]));
  }

  async insertAdvice(row) {
    const res = await this.q(
      `INSERT INTO payment_advice
        (source_key, voucher_no, voucher_type, voucher_date, bank_date, ledger_name, amount,
         bank_ledger, payment_mode, reference_no, narration, bills_json, party_json, tally_mobile,
         status, skip_reason, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        row.source_key, row.voucher_no, row.voucher_type, row.voucher_date, row.bank_date, row.ledger_name,
        row.amount, row.bank_ledger, row.payment_mode, row.reference_no, row.narration,
        JSON.stringify(row.bills || []), JSON.stringify(row.party || {}), row.tally_mobile,
        row.status, row.skip_reason,
      ]
    );
    return res.insertId;
  }

  /**
   * Refresh a row that has not gone out yet (Tally data can change until BRS).
   * A row already SENDING / SENT / DELIVERED / READ is only touched for
   * last_seen_at: what the supplier received is the record.
   */
  async refreshAdvice(id, row) {
    await this.q(
      `UPDATE payment_advice SET
         voucher_no = ?, voucher_type = ?, voucher_date = ?, bank_date = ?, ledger_name = ?, amount = ?,
         bank_ledger = ?, payment_mode = ?, reference_no = ?, narration = ?, bills_json = ?, party_json = ?,
         tally_mobile = ?, status = ?, skip_reason = ?, last_seen_at = NOW()
       WHERE payment_advice_id = ? AND status IN ('PENDING','NO_NUMBER','SKIPPED')`,
      [
        row.voucher_no, row.voucher_type, row.voucher_date, row.bank_date, row.ledger_name, row.amount,
        row.bank_ledger, row.payment_mode, row.reference_no, row.narration,
        JSON.stringify(row.bills || []), JSON.stringify(row.party || {}), row.tally_mobile,
        row.status, row.skip_reason, id,
      ]
    );
  }

  async touchSeen(id) {
    await this.q("UPDATE payment_advice SET last_seen_at = NOW() WHERE payment_advice_id = ?", [id]);
  }

  // --------------------------------------------------------------- worker

  /** SENDING rows a dead pass left behind: closed, never re-sent on their own. */
  async closeStaleSending(olderThanMs) {
    const res = await this.q(
      `UPDATE payment_advice
          SET status = 'FAILED', failure_code = 'INTERRUPTED',
              failure_reason = 'The server stopped while sending; check WhatsApp before resending',
              claim_token = NULL
        WHERE status = 'SENDING' AND claimed_at < (NOW() - INTERVAL ? SECOND)`,
      [Math.ceil(olderThanMs / 1000)]
    );
    return res.affectedRows || 0;
  }

  /** Atomically move up to `limit` PENDING rows to SENDING under `token`. */
  async claim(token, limit, startDate) {
    // A row a person queued by hand (force_send) goes whatever its date.
    const where = startDate ? "AND (bank_date >= ? OR force_send = 1)" : "";
    const params = startDate ? [token, startDate, limit] : [token, limit];
    await this.q(
      `UPDATE payment_advice
          SET status = 'SENDING', claim_token = ?, claimed_at = NOW(), attempts = attempts + 1
        WHERE status = 'PENDING' ${where}
        ORDER BY bank_date, payment_advice_id
        LIMIT ?`,
      params
    );
    return this.q("SELECT * FROM payment_advice WHERE claim_token = ? AND status = 'SENDING'", [token]);
  }

  async markSent(id, token, { sent_to, number_source, wa_message_id }) {
    const res = await this.q(
      `UPDATE payment_advice
          SET status = 'SENT', sent_to = ?, number_source = ?, wa_message_id = ?, sent_at = NOW(),
              failure_code = NULL, failure_reason = NULL, claim_token = NULL
        WHERE payment_advice_id = ? AND claim_token = ? AND status = 'SENDING'`,
      [sent_to, number_source, wa_message_id, id, token]
    );
    return res.affectedRows === 1;
  }

  async markFailed(id, token, { failure_code, failure_reason }) {
    await this.q(
      `UPDATE payment_advice
          SET status = 'FAILED', failure_code = ?, failure_reason = ?, claim_token = NULL
        WHERE payment_advice_id = ? AND claim_token = ? AND status = 'SENDING'`,
      [failure_code, String(failure_reason || "").slice(0, 500), id, token]
    );
  }

  /** Back to NO_NUMBER when the number vanished between claim and send. */
  async markNoNumber(id, token) {
    await this.q(
      `UPDATE payment_advice SET status = 'NO_NUMBER', claim_token = NULL, attempts = GREATEST(attempts, 1) - 1
        WHERE payment_advice_id = ? AND claim_token = ? AND status = 'SENDING'`,
      [id, token]
    );
  }

  async markSkippedFromSending(id, token, reason) {
    await this.q(
      `UPDATE payment_advice SET status = 'SKIPPED', skip_reason = ?, claim_token = NULL
        WHERE payment_advice_id = ? AND claim_token = ? AND status = 'SENDING'`,
      [reason, id, token]
    );
  }

  // -------------------------------------------------------------- webhook

  /** Move a sent row forward only (SENT -> DELIVERED -> READ), or to FAILED. */
  async applyDeliveryStatus(waMessageId, status, at, failure) {
    if (status === "delivered") {
      await this.q(
        `UPDATE payment_advice SET status = IF(status = 'SENT', 'DELIVERED', status),
                delivered_at = COALESCE(delivered_at, ?)
          WHERE wa_message_id = ? AND status IN ('SENT','DELIVERED','READ')`,
        [at, waMessageId]
      );
    } else if (status === "read") {
      await this.q(
        `UPDATE payment_advice SET status = 'READ', read_at = COALESCE(read_at, ?),
                delivered_at = COALESCE(delivered_at, ?)
          WHERE wa_message_id = ? AND status IN ('SENT','DELIVERED','READ')`,
        [at, at, waMessageId]
      );
    } else if (status === "failed") {
      await this.q(
        `UPDATE payment_advice SET status = 'FAILED', failure_code = ?, failure_reason = ?
          WHERE wa_message_id = ? AND status IN ('SENT','DELIVERED')`,
        [failure.code, String(failure.reason || "").slice(0, 500), waMessageId]
      );
    }
  }

  // ---------------------------------------------------------------- admin

  async getById(id) {
    const rows = await this.q("SELECT * FROM payment_advice WHERE payment_advice_id = ?", [id]);
    return rows[0] || null;
  }

  /**
   * FAILED / SKIPPED / NO_NUMBER back to PENDING (resend). Always a person's
   * action, so it is marked force_send: it goes even if dated before the
   * start date.
   */
  async requeue(id, fromStatuses) {
    const res = await this.q(
      `UPDATE payment_advice SET status = 'PENDING', force_send = 1, skip_reason = NULL, failure_code = NULL, failure_reason = NULL
        WHERE payment_advice_id = ? AND status IN (?)`,
      [id, fromStatuses]
    );
    return res.affectedRows === 1;
  }

  async skip(id, reason) {
    const res = await this.q(
      `UPDATE payment_advice SET status = 'SKIPPED', skip_reason = ?
        WHERE payment_advice_id = ? AND status IN ('PENDING','NO_NUMBER','FAILED')`,
      [reason, id]
    );
    return res.affectedRows === 1;
  }

  /** After a number is set for a ledger, its NO_NUMBER rows become PENDING. */
  async releaseNoNumber(ledgerName) {
    const res = await this.q(
      "UPDATE payment_advice SET status = 'PENDING' WHERE ledger_name = ? AND status = 'NO_NUMBER'",
      [ledgerName]
    );
    return res.affectedRows || 0;
  }

  /** After a ledger is marked "never send", its waiting rows are skipped. */
  async skipWaitingForLedger(ledgerName, reason) {
    const res = await this.q(
      `UPDATE payment_advice SET status = 'SKIPPED', skip_reason = ?
        WHERE ledger_name = ? AND status IN ('PENDING','NO_NUMBER')`,
      [reason, ledgerName]
    );
    return res.affectedRows || 0;
  }

  _filters({ from_date, to_date, status, search }) {
    const where = ["1 = 1"];
    const params = [];
    if (from_date) { where.push("a.bank_date >= ?"); params.push(from_date); }
    if (to_date) { where.push("a.bank_date <= ?"); params.push(to_date); }
    if (status) { where.push("a.status IN (?)"); params.push(String(status).split(",")); }
    if (search) {
      where.push("(a.ledger_name LIKE ? OR a.voucher_no LIKE ? OR a.reference_no LIKE ?)");
      const s = `%${search}%`;
      params.push(s, s, s);
    }
    return { where: where.join(" AND "), params };
  }

  async list({ from_date, to_date, status, search, sort = "bank_date", order = "desc", limit = 50, offset = 0 }) {
    const { where, params } = this._filters({ from_date, to_date, status, search });
    const col = SORTABLE[sort] || SORTABLE.bank_date;
    const dir = String(order).toLowerCase() === "asc" ? "ASC" : "DESC";
    const items = await this.q(
      `SELECT a.payment_advice_id, a.voucher_no, a.voucher_date, a.bank_date, a.ledger_name, a.amount,
              a.payment_mode, a.reference_no, a.status, a.skip_reason, a.sent_to, a.number_source,
              a.failure_code, a.failure_reason, a.attempts, a.sent_at, a.delivered_at, a.read_at,
              a.tally_mobile, c.whatsapp AS contact_whatsapp, c.skip AS contact_skip
         FROM payment_advice a
         LEFT JOIN payment_advice_contact c ON c.ledger_name = a.ledger_name
        WHERE ${where}
        ORDER BY ${col} ${dir}, a.payment_advice_id DESC
        LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    const [{ count }] = await this.q(`SELECT COUNT(*) AS count FROM payment_advice a WHERE ${where}`, params);
    return { items, count };
  }

  async summary({ from_date, to_date, search }) {
    const { where, params } = this._filters({ from_date, to_date, search });
    const rows = await this.q(
      `SELECT a.status, COUNT(*) AS n, COALESCE(SUM(a.amount), 0) AS amount
         FROM payment_advice a WHERE ${where} GROUP BY a.status`,
      params
    );
    const out = {};
    for (const s of Object.values(STATUS)) out[s] = { count: 0, amount: 0 };
    for (const r of rows) out[r.status] = { count: Number(r.n), amount: Number(r.amount) };
    return out;
  }
}

module.exports = (db) => new PaymentAdviceRepository(db);
module.exports.LOCKED_STATUSES = LOCKED_STATUSES;
