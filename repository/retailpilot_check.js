/** retailpilot_check: RetailPilot's values as last read, per bill. */

const CHUNK = 500;

/** The columns and join a listing needs; `on` is the bill's id column. */
const CHECK_COLUMNS = "rk.rp_values AS rk_values, rk.checked_at AS rk_checked_at";
const checkJoin = (kind, on) =>
  `LEFT JOIN retailpilot_check rk ON rk.kind = '${kind}' AND rk.record_id = ${on}`;

/**
 * Saves what a sync just read, in chunks (a sync reads thousands of bills).
 * @param q       (sql, params) => Promise
 * @param kind    "purchase" | "debit_note"
 * @param entries [{ id, values }]
 */
async function saveChecks(q, kind, entries) {
  for (let i = 0; i < entries.length; i += CHUNK) {
    const rows = entries.slice(i, i + CHUNK).map((e) => [kind, e.id, JSON.stringify(e.values)]);
    await q(
      `INSERT INTO retailpilot_check (kind, record_id, rp_values) VALUES ?
       ON DUPLICATE KEY UPDATE rp_values = VALUES(rp_values), checked_at = CURRENT_TIMESTAMP`,
      [rows]
    );
  }
}

module.exports = { CHECK_COLUMNS, checkJoin, saveChecks };
