/**
 * Expiry log - the rules, as pure functions (tested in expiry_log.test.js).
 *
 * Dates (build spec, business rules):
 *   - precision "day":   the printed date.
 *   - precision "month": expiry is the LAST day of that month, MFG the 1st.
 *   - precision "none":  no date printed - both dates stay empty.
 */

const STATUSES = ["open", "markdown", "transferred", "returned", "sold", "written_off"];
const PRECISIONS = ["day", "month", "none"];
const CAPTURE_MODES = ["barcode", "photo", "manual"];
const MATCH_SOURCES = ["barcode", "ai", "staff_pick", "not_in_master"];

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^(\d{4})-(\d{2})$/;

const pad = (n) => String(n).padStart(2, "0");

function isRealDay(s) {
  const m = DAY_RE.exec(String(s || ""));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

function monthParts(s) {
  const v = String(s || "");
  const m = MONTH_RE.exec(v) || DAY_RE.exec(v);
  if (!m) return null;
  const y = +m[1];
  const mo = +m[2];
  if (mo < 1 || mo > 12 || y < 2000 || y > 2100) return null;
  return { y, mo };
}

function lastDayOfMonth(y, mo) {
  return `${y}-${pad(mo)}-${pad(new Date(Date.UTC(y, mo, 0)).getUTCDate())}`;
}

/**
 * The stored dates for what staff entered. Returns { expiry_date, mfg_date }
 * or { error }. `expiry` is YYYY-MM-DD (day) or YYYY-MM (month); `mfg` is
 * optional, YYYY-MM-DD or YYYY-MM.
 */
function resolveDates({ precision, expiry, mfg }) {
  if (!PRECISIONS.includes(precision)) return { error: "date_precision must be day, month or none" };
  if (precision === "none") return { expiry_date: null, mfg_date: null };

  let expiry_date;
  if (precision === "day") {
    if (!isRealDay(expiry)) return { error: "Enter the expiry date (YYYY-MM-DD)" };
    expiry_date = expiry;
  } else {
    const p = monthParts(expiry);
    if (!p) return { error: "Enter the expiry month (YYYY-MM)" };
    expiry_date = lastDayOfMonth(p.y, p.mo);
  }

  let mfg_date = null;
  if (mfg != null && String(mfg).trim() !== "") {
    if (isRealDay(mfg)) mfg_date = mfg;
    else {
      const p = monthParts(mfg);
      if (!p || !MONTH_RE.test(String(mfg))) return { error: "MFG date must be YYYY-MM-DD or YYYY-MM" };
      mfg_date = `${p.y}-${pad(p.mo)}-01`;
    }
    if (mfg_date > expiry_date) return { error: "MFG date is after the expiry date" };
  }
  return { expiry_date, mfg_date };
}

/** Digits/letters only, as printed under the bars. */
function normalizeBarcode(raw) {
  const s = String(raw == null ? "" : raw).replace(/[\s-]/g, "");
  return /^[0-9A-Za-z]{4,32}$/.test(s) ? s : "";
}

/**
 * The same product's code as different scanners report it: a 12-digit
 * UPC-A is EAN-13 with a leading 0, and some readers drop that 0.
 */
function barcodeVariants(code) {
  const c = normalizeBarcode(code);
  if (!c) return [];
  const out = [c];
  if (/^\d{12}$/.test(c)) out.push(`0${c}`);
  if (/^0\d{12}$/.test(c)) out.push(c.slice(1));
  return out;
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

/**
 * The masterhub query for article barcodes. Table and column names come
 * from config (not a request), and are still checked to be bare
 * identifiers so a typo cannot become arbitrary SQL.
 */
function buildBarcodeQuery({ table, articleColumn, barcodeColumn, enabledColumn }) {
  if (!TABLE_RE.test(table || "") || !IDENT_RE.test(articleColumn || "") || !IDENT_RE.test(barcodeColumn || "")) {
    return null;
  }
  if (enabledColumn && !IDENT_RE.test(enabledColumn)) return null;
  return `
SELECT b.${articleColumn} AS article_id, b.${barcodeColumn} AS barcode
FROM ${table} b
WHERE b.${barcodeColumn} IS NOT NULL${enabledColumn ? ` AND b.${enabledColumn} = true` : ""}
ORDER BY b.${articleColumn}, b.${barcodeColumn}
`;
}

/** Rows from masterhub -> unique { barcode, product_id } pairs. */
function barcodeRows(rows) {
  const seen = new Set();
  const out = [];
  (rows || []).forEach((r) => {
    const barcode = normalizeBarcode(r.barcode);
    const pid = Number(String(r.article_id == null ? "" : r.article_id).trim());
    if (!barcode || !Number.isInteger(pid) || pid <= 0) return;
    const key = `${barcode}|${pid}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ barcode, product_id: pid });
  });
  return out;
}

/** Search words for the manual item search: 2+ characters, at most 8. */
function searchTerms(q) {
  return String(q || "")
    .toLowerCase()
    .replace(/[^a-z0-9.%\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .slice(0, 8);
}


/** RetailPilot's purchase-return attribute (masterhub derived.article_store_attributes). */
const RETURN_ATTRIBUTE = "purchase_return_allowed";
const RETURN_FLAG_QUERY = `
SELECT a.article_id, a.store_id, a.attr_value
FROM derived.article_store_attributes a
WHERE a.attr_id = '${RETURN_ATTRIBUTE}'
ORDER BY a.article_id, a.store_id`;

const TRUE_WORDS = new Set(["true", "t", "1", "yes", "y"]);
const FALSE_WORDS = new Set(["false", "f", "0", "no", "n"]);

/**
 * One purchase-return flag per item. RetailPilot resolves the attribute per
 * store; when an item's stores disagree it is taken as no return (the safe
 * side for staff), and counted in `mixed`. Values that are not a yes / no
 * are skipped.
 */
function returnFlagRows(raw) {
  const byItem = new Map();
  const stores = new Map();
  let skipped = 0;
  (raw || []).forEach((r) => {
    const id = Number(r && r.article_id);
    const v = String(r && r.attr_value != null ? r.attr_value : "").trim().toLowerCase();
    if (!Number.isInteger(id) || id <= 0) return skipped++;
    let allowed;
    if (TRUE_WORDS.has(v)) allowed = true;
    else if (FALSE_WORDS.has(v)) allowed = false;
    else return skipped++;
    if (!stores.has(id)) stores.set(id, new Set());
    stores.get(id).add(allowed);
    byItem.set(id, byItem.has(id) ? byItem.get(id) && allowed : allowed);
  });
  const rows = [...byItem].map(([product_id, return_allowed]) => ({ product_id, return_allowed }));
  const mixed = [...stores.values()].filter((s) => s.size > 1).length;
  return { rows, mixed, skipped };
}

module.exports = {
  RETURN_ATTRIBUTE,
  RETURN_FLAG_QUERY,
  returnFlagRows,
  STATUSES,
  PRECISIONS,
  CAPTURE_MODES,
  MATCH_SOURCES,
  resolveDates,
  lastDayOfMonth,
  normalizeBarcode,
  barcodeVariants,
  buildBarcodeQuery,
  barcodeRows,
  searchTerms,
};
