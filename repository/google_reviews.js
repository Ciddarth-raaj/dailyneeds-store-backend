/**
 * Storage for Google Reviews (docs/google-reviews.md).
 *
 * STATUS WRITES name the status they expect, so a double click or two people
 * can never both act on one reply.
 *
 * TEXT. The shared pool talks to MySQL in 3-byte utf8, which destroys emoji.
 * Review and reply text therefore travels as bytes: `bytes()` in, a BINARY
 * cast and `str()` out. Nothing about the shared pool changes.
 *
 * TIMES are passed in as JS Dates, never NOW(), so they compare correctly
 * whatever time zone the database session is in.
 *
 * ERRORS are re-thrown without the mysql driver's `sql`, which would put
 * customer text and the encrypted token into the log.
 */

const IN = "CONVERT(? USING utf8mb4)";
const bytes = (v) => (v === null || v === undefined ? null : Buffer.from(String(v), "utf8"));
const str = (v) => (Buffer.isBuffer(v) ? v.toString("utf8") : v);
const affected = (res) => (res && res.affectedRows === 1);

const TEXT_FIELDS = [
  "reviewer_name", "comment", "reply_text", "draft_text", "final_text", "outlet_name", "title", "account_title",
];
const decode = (row) => {
  if (!row) return row;
  for (const f of TEXT_FIELDS) if (f in row) row[f] = str(row[f]);
  return row;
};

const REVIEW_COLS = `r.google_review_id, r.review_id, r.location_id, CAST(r.reviewer_name AS BINARY) AS reviewer_name,
  r.star_rating, CAST(r.comment AS BINARY) AS comment, r.review_created_at, r.review_updated_at, r.review_update_time,
  CAST(r.reply_text AS BINARY) AS reply_text, r.reply_updated_at, r.reply_state, r.policy_violation, r.fetched_at`;

const REPLY_COLS = `p.reply_id, p.review_id, p.location_id, p.outlet_id, p.action, p.status,
  CAST(p.draft_text AS BINARY) AS draft_text, CAST(p.final_text AS BINARY) AS final_text, p.language,
  p.needs_attention, p.ai_call_id, p.is_edited, p.review_update_time, p.skip_reason, p.created_by, p.approved_by,
  p.approved_at, p.posted_at, p.failure_code, p.failure_reason, p.claim_token, p.claimed_at, p.created_at`;

/** The reply row that says where a review stands. A failed edit or delete changed nothing. */
const LATEST = `LEFT JOIN google_review_reply p ON p.reply_id = (
    SELECT MAX(x.reply_id) FROM google_review_reply x
     WHERE x.review_id = r.review_id AND NOT (x.status = 'FAILED' AND x.action <> 'REPLY'))`;

const WAITING = "(r.reply_text IS NULL AND p.action = 'REPLY' AND p.status IN ('DRAFT','FAILED','STALE','POSTING'))";

class GoogleReviewsRepository {
  constructor(db) {
    this.db = db;
  }

  q(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.query(sql, params, (err, result) => {
        if (!err) return resolve(result);
        const safe = new Error(`Database error ${err.code || ""}`.trim());
        safe.code = err.code;
        reject(safe);
      });
    });
  }

  // ----------------------------------------------------------- connection

  async getConnection() {
    const rows = await this.q("SELECT * FROM google_review_connection WHERE connection_id = 1");
    return decode(rows[0]) || null;
  }

  async saveState({ hash, userId, expires }) {
    await this.q(
      `UPDATE google_review_connection
          SET oauth_state_hash = ?, oauth_state_user_id = ?, oauth_state_expires = ? WHERE connection_id = 1`,
      [hash, userId, expires]
    );
  }

  /** Uses up a sign-in state. The user who started it, or null: wrong, used or expired. */
  async consumeState(hash, now) {
    const rows = await this.q(
      `SELECT oauth_state_user_id AS user_id FROM google_review_connection
        WHERE connection_id = 1 AND oauth_state_hash = ? AND oauth_state_expires > ?`,
      [hash, now]
    );
    if (!rows[0]) return null;
    const res = await this.q(
      `UPDATE google_review_connection
          SET oauth_state_hash = NULL, oauth_state_user_id = NULL, oauth_state_expires = NULL
        WHERE connection_id = 1 AND oauth_state_hash = ? AND oauth_state_expires > ?`,
      [hash, now]
    );
    return affected(res) ? rows[0].user_id : null;
  }

  async saveConnection({ account_name, account_title, enc, iv, tag, userId, now }) {
    await this.q(
      `UPDATE google_review_connection
          SET account_name = ?, account_title = ${IN}, refresh_token_enc = ?, refresh_token_iv = ?, refresh_token_tag = ?,
              status = 'CONNECTED', last_error = NULL, connected_by = ?, connected_at = ?,
              first_connected_at = COALESCE(first_connected_at, ?)
        WHERE connection_id = 1`,
      [account_name, bytes(account_title), enc, iv, tag, userId, now, now]
    );
  }

  async markBroken(reason) {
    await this.q(
      "UPDATE google_review_connection SET status = 'BROKEN', last_error = ? WHERE connection_id = 1 AND status = 'CONNECTED'",
      [String(reason).slice(0, 500)]
    );
  }

  // ------------------------------------------------------------ locations

  listOutlets() {
    return this.q("SELECT outlet_id, outlet_name, outlet_nickname, is_active FROM outlets ORDER BY outlet_nickname");
  }

  async listLocations({ activeOnly = false } = {}) {
    const rows = await this.q(
      `SELECT l.*, CAST(l.title AS BINARY) AS title, o.outlet_name, o.outlet_nickname
         FROM google_review_location l LEFT JOIN outlets o ON o.outlet_id = l.outlet_id
        ${activeOnly ? "WHERE l.is_active = 1" : ""}
        ORDER BY l.store_code, l.location_id`
    );
    return rows.map(decode);
  }

  async upsertLocation({ location_name, title, store_code, place_id }) {
    await this.q(
      `INSERT INTO google_review_location (location_name, title, store_code, place_id) VALUES (?, ${IN}, ?, ?)
       ON DUPLICATE KEY UPDATE title = VALUES(title), store_code = VALUES(store_code), place_id = VALUES(place_id), is_active = 1`,
      [location_name, bytes(title), store_code, place_id]
    );
  }

  async deactivateLocationsExcept(names) {
    await this.q("UPDATE google_review_location SET is_active = 0 WHERE location_name NOT IN (?)", [names]);
  }

  /** Automatic match: only where nobody chose by hand and nothing is set. */
  async autoSetOutlet(locationId, outletId) {
    const res = await this.q(
      `UPDATE IGNORE google_review_location SET outlet_id = ?
        WHERE location_id = ? AND outlet_id IS NULL AND outlet_set_by IS NULL`,
      [outletId, locationId]
    );
    return affected(res);
  }

  async setOutlet(locationId, outletId, userId) {
    await this.q("UPDATE google_review_location SET outlet_id = ?, outlet_set_by = ? WHERE location_id = ?", [
      outletId, userId, locationId,
    ]);
  }

  async saveLocationTotals(locationId, { average_rating, total_review_count }) {
    await this.q("UPDATE google_review_location SET average_rating = ?, total_review_count = ? WHERE location_id = ?", [
      average_rating, total_review_count, locationId,
    ]);
  }

  async saveSyncOk(locationId, at, full) {
    await this.q(
      `UPDATE google_review_location SET last_sync_at = ?, last_sync_error = NULL ${full ? ", last_full_sync_at = ?" : ""}
        WHERE location_id = ?`,
      full ? [at, at, locationId] : [at, locationId]
    );
  }

  async saveSyncError(locationId, message) {
    await this.q("UPDATE google_review_location SET last_sync_error = ? WHERE location_id = ?", [
      String(message).slice(0, 500), locationId,
    ]);
  }

  // ---------------------------------------------------------- review cache

  async getReviews(ids) {
    if (!ids.length) return new Map();
    const rows = await this.q(`SELECT ${REVIEW_COLS} FROM google_review r WHERE r.review_id IN (?)`, [ids]);
    return new Map(rows.map((r) => [r.review_id, decode(r)]));
  }

  async upsertReview(r) {
    await this.q(
      `INSERT INTO google_review
         (review_id, location_id, reviewer_name, star_rating, comment, review_created_at, review_updated_at,
          review_update_time, reply_text, reply_updated_at, reply_state, policy_violation, fetched_at)
       VALUES (?, ?, ${IN}, ?, ${IN}, ?, ?, ?, ${IN}, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE location_id = VALUES(location_id), reviewer_name = VALUES(reviewer_name),
         star_rating = VALUES(star_rating), comment = VALUES(comment), review_created_at = VALUES(review_created_at),
         review_updated_at = VALUES(review_updated_at), review_update_time = VALUES(review_update_time),
         reply_text = VALUES(reply_text), reply_updated_at = VALUES(reply_updated_at),
         reply_state = VALUES(reply_state), policy_violation = VALUES(policy_violation), fetched_at = VALUES(fetched_at)`,
      [
        r.review_id, r.location_id, bytes(r.reviewer_name), r.star_rating, bytes(r.comment), r.review_created_at,
        r.review_updated_at, r.review_update_time, bytes(r.reply_text), r.reply_updated_at, r.reply_state,
        r.policy_violation, r.fetched_at,
      ]
    );
  }

  async deleteReview(reviewId) {
    await this.q("DELETE FROM google_review WHERE review_id = ?", [reviewId]);
  }

  /** After a complete read: rows that read did not see. */
  async deleteNotSeenSince(locationId, startedAt) {
    const res = await this.q("DELETE FROM google_review WHERE location_id = ? AND fetched_at < ?", [locationId, startedAt]);
    return res.affectedRows;
  }

  async purgeOlderThan(cutoff) {
    const res = await this.q("DELETE FROM google_review WHERE fetched_at < ?", [cutoff]);
    return res.affectedRows;
  }

  /** New unanswered reviews nobody (and no draft) has touched yet. */
  async listForAutoDraft(since, limit) {
    const rows = await this.q(
      `SELECT ${REVIEW_COLS} FROM google_review r
         JOIN google_review_location l ON l.location_id = r.location_id AND l.is_active = 1
        WHERE r.review_created_at > ? AND r.reply_text IS NULL
          AND NOT EXISTS (SELECT 1 FROM google_review_reply x WHERE x.review_id = r.review_id)
        ORDER BY r.review_created_at DESC LIMIT ?`,
      [since, limit]
    );
    return rows.map(decode);
  }

  // ---------------------------------------------------------------- lists

  _filters(f) {
    const where = ["l.is_active = 1"];
    const params = [];
    const add = (sql, ...p) => { where.push(sql); params.push(...p); };
    if (f.outletIds) add("l.outlet_id IN (?)", f.outletIds);
    if (f.location_id) add("r.location_id = ?", f.location_id);
    if (f.outlet_id) add("l.outlet_id = ?", f.outlet_id);
    if (f.stars) add("r.star_rating = ?", f.stars);
    if (f.replied === "yes") add("r.reply_text IS NOT NULL");
    if (f.replied === "no") add("r.reply_text IS NULL");
    if (f.from) add("r.review_created_at >= ?", f.from);
    if (f.to) add("r.review_created_at < ?", f.to);
    if (f.search) {
      const like = bytes(`%${String(f.search).replace(/[\\%_]/g, "\\$&")}%`);
      add(`(r.comment LIKE ${IN} OR r.reviewer_name LIKE ${IN})`, like, like);
    }
    if (f.review_id) add("r.review_id = ?", f.review_id);
    if (f.waiting) add(WAITING);
    return { where: where.join(" AND "), params };
  }

  /** Rows of { review..., location, reply: latest reply row or null }. */
  async list(f) {
    const { where, params } = this._filters(f);
    const from = `FROM google_review r JOIN google_review_location l ON l.location_id = r.location_id ${LATEST}`;
    const order = f.waiting
      ? "p.needs_attention DESC, (r.star_rating IS NOT NULL AND r.star_rating <= 2) DESC, r.review_created_at DESC"
      : "r.review_created_at DESC";
    const rows = await this.q(
      `SELECT ${REVIEW_COLS}, l.outlet_id, l.store_code, l.place_id, CAST(l.title AS BINARY) AS title, p.reply_id
         ${from} WHERE ${where} ORDER BY ${order}, r.google_review_id DESC LIMIT ? OFFSET ?`,
      [...params, f.limit || 20, f.offset || 0]
    );
    const [{ n }] = await this.q(`SELECT COUNT(*) AS n ${from} WHERE ${where}`, params);
    const ids = rows.map((r) => r.reply_id).filter(Boolean);
    const replies = new Map();
    if (ids.length) {
      const found = await this.q(`SELECT ${REPLY_COLS} FROM google_review_reply p WHERE p.reply_id IN (?)`, [ids]);
      found.forEach((p) => replies.set(p.reply_id, decode(p)));
    }
    return { items: rows.map((r) => ({ ...decode(r), reply: replies.get(r.reply_id) || null })), count: Number(n) };
  }

  async getReviewWithReply(reviewId, outletIds) {
    const { items } = await this.list({ review_id: reviewId, outletIds, limit: 1 });
    return items[0] || null;
  }

  async summary(outletIds) {
    const scope = outletIds ? "AND l.outlet_id IN (?)" : "";
    const rows = await this.q(
      `SELECT l.location_id, l.outlet_id, l.store_code, CAST(l.title AS BINARY) AS title, o.outlet_name, o.outlet_nickname,
              l.place_id, l.average_rating, l.total_review_count, l.last_sync_at, l.last_sync_error,
              COALESCE(SUM(r.review_id IS NOT NULL AND r.reply_text IS NULL), 0) AS unanswered,
              COALESCE(SUM(${WAITING}), 0) AS waiting
         FROM google_review_location l
         LEFT JOIN outlets o ON o.outlet_id = l.outlet_id
         LEFT JOIN google_review r ON r.location_id = l.location_id
         ${LATEST}
        WHERE l.is_active = 1 ${scope}
        GROUP BY l.location_id ORDER BY l.store_code, l.location_id`,
      outletIds ? [outletIds] : []
    );
    return rows.map(decode);
  }

  // -------------------------------------------------------------- replies

  async getReply(id) {
    const rows = await this.q(`SELECT ${REPLY_COLS} FROM google_review_reply p WHERE p.reply_id = ?`, [id]);
    return decode(rows[0]) || null;
  }

  /** Open DRAFT / FAILED replies for these reviews. POSTING belongs to whoever claimed it. */
  async getOpenReplies(reviewIds) {
    if (!reviewIds.length) return [];
    const rows = await this.q(
      `SELECT ${REPLY_COLS} FROM google_review_reply p WHERE p.open_review_id IN (?) AND p.status IN ('DRAFT','FAILED')`,
      [reviewIds]
    );
    return rows.map(decode);
  }

  /** The new id, or null when the review already has an open row. */
  async insertReply(p) {
    try {
      const res = await this.q(
        `INSERT INTO google_review_reply
           (review_id, location_id, outlet_id, action, status, draft_text, final_text, language, needs_attention,
            ai_call_id, is_edited, review_update_time, created_by, approved_by, approved_at, claim_token, claimed_at)
         VALUES (?, ?, ?, ?, ?, ${IN}, ${IN}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          p.review_id, p.location_id, p.outlet_id, p.action || "REPLY", p.status || "DRAFT", bytes(p.draft_text),
          bytes(p.final_text), p.language || null, p.needs_attention ? 1 : 0, p.ai_call_id || null, p.is_edited ? 1 : 0,
          p.review_update_time, p.created_by || null, p.approved_by || null, p.approved_at || null,
          p.claim_token || null, p.claimed_at || null,
        ]
      );
      return res.insertId;
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY") return null;
      throw err;
    }
  }

  /** `seen` is the row as read: its status and text must still be the same. */
  _unchanged(seen) {
    const text = seen.final_text !== null && seen.final_text !== undefined ? seen.final_text : seen.draft_text;
    return {
      sql: "reply_id = ? AND status = ? AND CAST(COALESCE(final_text, draft_text) AS BINARY) <=> ?",
      params: [seen.reply_id, seen.status, bytes(text)],
    };
  }

  /** Replace an open draft with a new one. */
  async redraft(seen, d) {
    const u = this._unchanged(seen);
    const res = await this.q(
      `UPDATE google_review_reply
          SET status = 'DRAFT', draft_text = ${IN}, final_text = ${IN}, language = ?, needs_attention = ?, ai_call_id = ?,
              is_edited = ?, review_update_time = ?, approved_by = NULL, approved_at = NULL,
              failure_code = NULL, failure_reason = NULL
        WHERE ${u.sql} AND status IN ('DRAFT','FAILED')`,
      [
        bytes(d.draft_text), bytes(d.final_text), d.language || null, d.needs_attention ? 1 : 0, d.ai_call_id || null,
        d.is_edited ? 1 : 0, d.review_update_time, ...u.params,
      ]
    );
    return affected(res);
  }

  async editDraft(seen, text) {
    const u = this._unchanged(seen);
    const res = await this.q(
      `UPDATE google_review_reply SET final_text = ${IN}, is_edited = 1 WHERE ${u.sql} AND status IN ('DRAFT','FAILED')`,
      [bytes(text), ...u.params]
    );
    return affected(res);
  }

  /** DRAFT (or a FAILED one approved again) -> POSTING, for one caller only and only for this exact text. */
  async claim(seen, { text, token, userId, now }) {
    const u = this._unchanged({ ...seen, final_text: text });
    const res = await this.q(
      `UPDATE google_review_reply
          SET status = 'POSTING', final_text = ${IN}, claim_token = ?, claimed_at = ?, approved_by = ?, approved_at = ?,
              failure_code = NULL, failure_reason = NULL
        WHERE ${u.sql} AND action = 'REPLY' AND status IN ('DRAFT','FAILED')`,
      [bytes(text), token, now, userId, now, ...u.params]
    );
    return affected(res);
  }

  async finishPosted(id, token, now) {
    const res = await this.q(
      `UPDATE google_review_reply
          SET status = 'POSTED', posted_at = ?, claim_token = NULL, failure_code = NULL, failure_reason = NULL
        WHERE reply_id = ? AND claim_token = ? AND status = 'POSTING'`,
      [now, id, token]
    );
    return affected(res);
  }

  async finishFailed(id, token, { code, reason }) {
    const res = await this.q(
      `UPDATE google_review_reply SET status = 'FAILED', claim_token = NULL, failure_code = ?, failure_reason = ?
        WHERE reply_id = ? AND claim_token = ? AND status = 'POSTING'`,
      [String(code || "UNKNOWN").slice(0, 64), String(reason || "").slice(0, 500), id, token]
    );
    return affected(res);
  }

  async finishSkipped(id, token, reason) {
    const res = await this.q(
      `UPDATE google_review_reply SET status = 'SKIPPED', skip_reason = ?, claim_token = NULL
        WHERE reply_id = ? AND claim_token = ? AND status = 'POSTING'`,
      [reason, id, token]
    );
    return affected(res);
  }

  /** Still POSTING, waiting for Google to answer whether the reply is there. */
  async noteUnconfirmed(id, token) {
    await this.q(
      `UPDATE google_review_reply
          SET failure_code = 'UNCONFIRMED', failure_reason = 'Google did not confirm; checking whether the reply is there'
        WHERE reply_id = ? AND claim_token = ? AND status = 'POSTING'`,
      [id, token]
    );
  }

  async listStalePosting(before) {
    const rows = await this.q(
      `SELECT ${REPLY_COLS} FROM google_review_reply p WHERE p.status = 'POSTING' AND p.claimed_at < ? ORDER BY p.claimed_at LIMIT 50`,
      [before]
    );
    return rows.map(decode);
  }

  /** Close an open draft: SKIPPED with a reason. */
  async skip(seen, reason) {
    const res = await this.q(
      "UPDATE google_review_reply SET status = 'SKIPPED', skip_reason = ? WHERE reply_id = ? AND status = ?",
      [reason, seen.reply_id, seen.status]
    );
    return affected(res);
  }

  async markStale(seen) {
    const res = await this.q(
      "UPDATE google_review_reply SET status = 'STALE' WHERE reply_id = ? AND status = ? AND status IN ('DRAFT','FAILED')",
      [seen.reply_id, seen.status]
    );
    return affected(res);
  }

  /** A FAILED reply that Google shows after all (it arrived late). */
  async failedWasPosted(id, now) {
    const res = await this.q(
      `UPDATE google_review_reply SET status = 'POSTED', posted_at = ?, failure_code = NULL, failure_reason = NULL
        WHERE reply_id = ? AND status = 'FAILED' AND action = 'REPLY'`,
      [now, id]
    );
    return affected(res);
  }

  /** After a complete read: open drafts of this outlet whose review is gone. */
  async skipOrphanDrafts(locationId, reason) {
    await this.q(
      `UPDATE google_review_reply p LEFT JOIN google_review r ON r.review_id = p.review_id
          SET p.status = 'SKIPPED', p.skip_reason = ?
        WHERE p.location_id = ? AND p.action = 'REPLY' AND p.status IN ('DRAFT','FAILED') AND r.review_id IS NULL`,
      [reason, locationId]
    );
  }

  async insertAiCall(c) {
    const res = await this.q(
      `INSERT INTO ai_call_log (purpose, employee_id, model, input_tokens, output_tokens, cost_usd, latency_ms, result_json)
       VALUES ('google_review_reply', ?, ?, ?, ?, ?, ?, ?)`,
      [c.employee_id, c.model, c.input_tokens, c.output_tokens, c.cost_usd, c.latency_ms, c.result_json]
    );
    return res.insertId;
  }
}

module.exports = (db) => new GoogleReviewsRepository(db);
