/**
 * Pure helpers for Supplier Payment Advice: phone numbers, money, words, and
 * the reference shown to the supplier. No I/O here, so all of it is tested
 * directly (utils/payment_advice.test.js).
 */

/**
 * 91XXXXXXXXXX for an Indian mobile, else "". Takes the first number when a
 * field holds several ("98xxx / 97xxx", "98xxx, 044-xxx").
 */
function normaliseMobile(raw) {
  if (raw === null || raw === undefined) return "";
  for (const part of String(raw).split(/[,/;]| {2,}/)) {
    let d = part.replace(/\D/g, "");
    d = d.replace(/^0+/, "");
    if (d.length === 12 && d.startsWith("91") && /[6-9]/.test(d[2])) return d;
    if (d.length === 10 && /[6-9]/.test(d[0])) return `91${d}`;
  }
  return "";
}

/** Indian digit grouping: 12,34,567.00 */
function inr(value) {
  const n = Number(value) || 0;
  const neg = n < 0;
  const [whole, frac] = Math.abs(n).toFixed(2).split(".");
  let out = whole;
  if (whole.length > 3) {
    const head = whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
    out = `${head},${whole.slice(-3)}`;
  }
  return `${neg ? "-" : ""}${out}.${frac}`;
}

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten",
  "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

const two = (n) => (n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? ` ${ONES[n % 10]}` : ""));
const three = (n) => {
  const h = Math.floor(n / 100);
  const r = n % 100;
  let s = h ? `${ONES[h]} Hundred` : "";
  if (r) s += (s ? " " : "") + two(r);
  return s;
};

/** "Rupees One Lakh Twenty Five Thousand ... and Fifty Paise Only" */
function rupeesInWords(amount) {
  const total = Math.round((Number(amount) || 0) * 100);
  let rupees = Math.floor(total / 100);
  const paise = total % 100;
  const parts = [];
  const crore = Math.floor(rupees / 1e7); rupees %= 1e7;
  const lakh = Math.floor(rupees / 1e5); rupees %= 1e5;
  const thousand = Math.floor(rupees / 1e3); rupees %= 1e3;
  if (crore) parts.push(`${three(crore)} Crore`);
  if (lakh) parts.push(`${two(lakh)} Lakh`);
  if (thousand) parts.push(`${two(thousand)} Thousand`);
  if (rupees) parts.push(three(rupees));
  let s = `Rupees ${parts.join(" ") || "Zero"}`;
  if (paise) s += ` and ${two(paise)} Paise`;
  return `${s} Only`;
}

/**
 * The reference the supplier matches against: the bank UTR, else a real
 * instrument / cheque number, else the voucher number. Tally's
 * UNIQUEREFERENCENUMBER is its own internal id and is never sent here.
 */
function paymentReference(advice) {
  for (const v of [advice.reference_no]) {
    if (v && String(v).replace(/[0\s]/g, "")) return String(v);
  }
  return advice.voucher_no ? `Voucher ${advice.voucher_no}` : "-";
}

/** 07-12-2026 from a Date or YYYY-MM-DD. */
function ddmmyyyy(value) {
  if (!value) return "-";
  const s = value instanceof Date ? isoDate(value) : String(value).slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : s;
}

/** 07 Dec 2026 */
function prettyDate(value) {
  if (!value) return "-";
  const s = value instanceof Date ? isoDate(value) : String(value).slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return s;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${m[3]} ${months[Number(m[2]) - 1]} ${m[1]}`;
}

/** YYYY-MM-DD of a Date in its own (server-local) calendar. */
function isoDate(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function escapeHtml(s) {
  return String(s === null || s === undefined ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** A filename WhatsApp shows the supplier: letters, digits, _ and - only. */
function safeFileName(s) {
  return String(s || "").replace(/[^A-Za-z0-9 ._-]/g, "").trim().replace(/\s+/g, "_").slice(0, 60) || "party";
}

module.exports = {
  normaliseMobile,
  inr,
  rupeesInWords,
  paymentReference,
  ddmmyyyy,
  prettyDate,
  isoDate,
  escapeHtml,
  safeFileName,
};
