#!/usr/bin/env node
/**
 * READ-ONLY: pull one Paytm MID's settlement rows for one day from the
 * Settlement Detail API, summarise them and (optionally) compare them with the
 * Payment report CSV downloaded from the Paytm dashboard.
 *
 *   node scripts/diagnostics/paytm-settlement-probe.js --mid DAILYN57706925442734 --date 2026-12-16
 *   node scripts/diagnostics/paytm-settlement-probe.js --mid ... --date 2026-12-16 --compare /path/report.csv
 *
 * Options
 *   --mid <MID>          the Paytm MID (required)
 *   --date YYYY-MM-DD    the TRANSACTION date being checked (required)
 *   --from / --to        the startDate / endDate sent to Paytm (default: --date
 *                        for both). The API seems to filter on the PAYOUT date,
 *                        so widen --to (at most 7 days in all) to catch sales of
 *                        --date that were paid out later.
 *   --compare <csv>      the dashboard Payment report to compare with
 *   --first-page <n>     pageNum of the first page (default 1)
 *
 * Credentials come from the environment (the server's .env) and nothing else,
 * one set per MID - the MID upper-cased, anything not A-Z/0-9 turned into _:
 *   PAYTM_SETTLEMENT_<MID>_CLIENT_ID
 *   PAYTM_SETTLEMENT_<MID>_CLIENT_SECRET
 *   PAYTM_SETTLEMENT_<MID>_EMAIL
 * falling back to PAYTM_SETTLEMENT_CLIENT_ID / _CLIENT_SECRET / _EMAIL when a
 * MID has no set of its own. Only the variable NAMES are ever printed - never
 * a value, the signed token or the request headers.
 *
 * Writes nothing: no database connection is opened and no file is written.
 * Everything goes to stdout. Production API only (Paytm has no staging).
 */
const crypto = require("crypto");
const https = require("https");
const fs = require("fs");

const URL_SETTLEMENT = "https://secure.paytmpayments.com/merchant-settlement/SettlementDetail";
const PAGE_SIZE = 20;
const MAX_PAGES = 1000;
const MAX_SPAN_DAYS = 7;
const CODE_SUCCESS = "00000000";
const CODE_NO_RECORDS = "10010007";
const CODE_RETRY = "00000900";
const RETRY_DELAYS_MS = [2000, 5000, 10000];
const SALE_TYPES = new Set(["ACQUIRING"]);

/* ---------------------------------------------------------------- credentials */

function envKeyForMid(mid) {
  return String(mid).toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** { clientId, secret, email, source } or throws naming the missing variables. */
function credentialsFor(mid, env = process.env) {
  const own = `PAYTM_SETTLEMENT_${envKeyForMid(mid)}_`;
  const shared = "PAYTM_SETTLEMENT_";
  for (const prefix of [own, shared]) {
    const clientId = (env[`${prefix}CLIENT_ID`] || "").trim();
    const secret = (env[`${prefix}CLIENT_SECRET`] || "").trim();
    const email = (env[`${prefix}EMAIL`] || "").trim();
    if (clientId && secret && email) return { clientId, secret, email, source: `${prefix}*` };
  }
  const names = ["CLIENT_ID", "CLIENT_SECRET", "EMAIL"];
  const status = (prefix) => names.map((n) => `${prefix}${n}=${env[`${prefix}${n}`] ? "set" : "missing"}`).join(", ");
  throw new Error(`no complete Paytm settlement credentials for ${mid}: ${status(own)}; ${status(shared)}`);
}

/* ---------------------------------------------------------------------- token */

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** HS256 JWT signed with the client secret; claims email, iat, iss = "PAYTM". */
function signToken({ email, secret }, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ email, iat: nowSeconds, iss: "PAYTM" }));
  const sig = b64url(crypto.createHmac("sha256", secret).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

/* ------------------------------------------------------------------- response */

/** First value found (depth-first) for any of the given keys. */
function deepFind(obj, keys, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 6) return undefined;
  for (const k of keys) if (obj[k] !== undefined && typeof obj[k] !== "object") return obj[k];
  for (const v of Object.values(obj)) {
    const found = deepFind(v, keys, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The largest array of plain objects anywhere in the response: the rows. */
function findRows(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 6) return null;
  let best = null;
  if (Array.isArray(obj)) {
    if (obj.length && obj.every((x) => x && typeof x === "object" && !Array.isArray(x))) best = obj;
    return best;
  }
  for (const v of Object.values(obj)) {
    const rows = findRows(v, depth + 1);
    if (rows && (!best || rows.length > best.length)) best = rows;
  }
  return best;
}

/** Key names and types only, no values: what the response looks like. */
function shapeOf(obj, depth = 0) {
  if (Array.isArray(obj)) return obj.length ? [shapeOf(obj[0], depth + 1), `x${obj.length}`] : [];
  if (obj && typeof obj === "object") {
    if (depth > 4) return "{...}";
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[k] = shapeOf(v, depth + 1);
    return out;
  }
  return obj === null ? "null" : typeof obj;
}

function parseResponse(json) {
  const code = String(deepFind(json, ["resultCode", "responseCode", "code"]) ?? "");
  const message = String(deepFind(json, ["resultMsg", "resultMessage", "responseMessage", "message"]) ?? "");
  const status = String(deepFind(json, ["resultStatus", "status"]) ?? "");
  return { code, message, status, rows: findRows(json) || [] };
}

/* ----------------------------------------------------------------------- rows */

const normKey = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, "");
const FIELD_ALIASES = {
  transactionId: ["transactionid", "txnid", "transid"],
  transactionType: ["transactiontype", "txntype", "type"],
  transactionDate: ["transactiondate", "txndate", "transactiontime", "txntime"],
  payoutDate: ["payoutdate", "settleddate", "settlementdate"],
  posId: ["posid", "paytmtid", "tid"],
  gateway: ["gateway", "bankgateway", "gatewayname"],
  paymentMode: ["paymentmode", "paymode", "paymentmodename"],
  amount: ["amount", "txnamount", "transactionamount"],
  commission: ["commission", "mdr"],
  gst: ["gst", "tax"],
  settledAmount: ["settledamount", "settlementamount", "netamount"],
  utrNo: ["utrno", "utr", "utrnumber"],
};

const clean = (v) => (v === undefined || v === null ? "" : String(v).trim().replace(/^["']+|["']+$/g, ""));

function pick(row, field) {
  const byNorm = {};
  for (const [k, v] of Object.entries(row)) byNorm[normKey(k)] = v;
  for (const alias of FIELD_ALIASES[field]) if (byNorm[alias] !== undefined) return clean(byNorm[alias]);
  return "";
}

/** YYYY-MM-DD from "2026-12-16 11:59:20", "16-12-2026 ...", "16/12/2026" or epoch ms/s (IST). */
function toDay(value) {
  const v = clean(value);
  let m;
  if ((m = v.match(/^(\d{4})-(\d{2})-(\d{2})/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = v.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/))) return `${m[3]}-${m[2]}-${m[1]}`;
  if (/^\d{10}(\d{3})?$/.test(v)) {
    const ms = v.length === 10 ? Number(v) * 1000 : Number(v);
    return new Date(ms + 330 * 60000).toISOString().slice(0, 10);
  }
  return "";
}

/** Rupees as integer paise, so totals add up exactly. */
function paise(value) {
  const v = clean(value).replace(/,/g, "");
  if (v === "") return 0;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}
const rupees = (p) => (p / 100).toFixed(2);

function normalise(row) {
  return {
    transactionId: pick(row, "transactionId"),
    transactionType: pick(row, "transactionType").toUpperCase(),
    transactionDay: toDay(pick(row, "transactionDate")),
    payoutDay: toDay(pick(row, "payoutDate")),
    posId: pick(row, "posId"),
    gateway: pick(row, "gateway"),
    paymentMode: pick(row, "paymentMode"),
    amount: paise(pick(row, "amount")),
    commission: paise(pick(row, "commission")),
    gst: paise(pick(row, "gst")),
    settledAmount: paise(pick(row, "settledAmount")),
    utrNo: pick(row, "utrNo"),
  };
}

/* ------------------------------------------------------------------- transport */

function httpsPostJson(url, headers, body, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(
      url,
      { method: "POST", headers: { ...headers, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }, timeout: timeoutMs },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode, text }));
      }
    );
    // Only the message: never the request, whose headers hold the token.
    req.on("timeout", () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on("error", (e) => reject(new Error(e.message)));
    req.end(data);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One page, with retries for 00000900, HTTP 5xx and network errors.
 * Returns { code, message, rows, shape, attempts }.
 */
async function fetchPage({ mid, from, to, pageNum, creds, transport = httpsPostJson, delays = RETRY_DELAYS_MS }) {
  let last;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) await sleep(delays[attempt - 1]);
    const body = {
      request: {
        head: { reqMsgId: crypto.randomUUID() },
        body: { mid, startDate: from, endDate: to, pageNum, pageSize: PAGE_SIZE },
      },
    };
    const headers = { clientId: creds.clientId, Authorization: `Bearer ${signToken(creds)}` };
    let res;
    try {
      res = await transport(URL_SETTLEMENT, headers, body);
    } catch (e) {
      last = { retry: true, error: `network: ${e.message}` };
      continue;
    }
    if (res.status >= 500) {
      last = { retry: true, error: `HTTP ${res.status}` };
      continue;
    }
    let json;
    try {
      json = JSON.parse(res.text);
    } catch (e) {
      throw new Error(`HTTP ${res.status}: response is not JSON (${String(res.text).slice(0, 200)})`);
    }
    const parsed = parseResponse(json);
    if (parsed.code === CODE_RETRY) {
      last = { retry: true, error: `${parsed.code} ${parsed.message}` };
      continue;
    }
    return { ...parsed, httpStatus: res.status, shape: shapeOf(json), attempts: attempt + 1 };
  }
  throw new Error(`page ${pageNum}: gave up after ${delays.length + 1} attempts (${last && last.error})`);
}

/** Every page until one is short or says no records. */
async function fetchAll({ mid, from, to, creds, firstPage = 1, transport, delays, log = () => {} }) {
  const rows = [];
  let shape = null;
  let previousIds = null;
  for (let i = 0, pageNum = firstPage; i < MAX_PAGES; i++, pageNum++) {
    const page = await fetchPage({ mid, from, to, pageNum, creds, transport, delays });
    if (!shape) shape = page.shape;
    log(`  page ${pageNum}: code ${page.code || "(none)"} ${page.message} - ${page.rows.length} row(s)${page.attempts > 1 ? `, ${page.attempts} attempts` : ""}`);
    if (page.code === CODE_NO_RECORDS) return { rows, shape, pages: i + 1, ended: "no records (10010007)" };
    if (page.code !== CODE_SUCCESS) {
      throw new Error(`page ${pageNum}: Paytm answered ${page.code || "no result code"} (HTTP ${page.httpStatus}) ${page.message}`);
    }
    const ids = page.rows.map((r) => pick(r, "transactionId") + "|" + pick(r, "transactionType")).join(",");
    if (previousIds !== null && ids && ids === previousIds) {
      throw new Error(`page ${pageNum} repeats page ${pageNum - 1}: pageNum looks ignored - try --first-page 0`);
    }
    previousIds = ids;
    rows.push(...page.rows);
    if (page.rows.length < PAGE_SIZE) return { rows, shape, pages: i + 1, ended: `short page (${page.rows.length} < ${PAGE_SIZE})` };
  }
  throw new Error(`stopped after ${MAX_PAGES} pages without a short page`);
}

/* ---------------------------------------------------------------------- CSV */

/** RFC 4180-ish CSV: quoted fields, "" escapes, CRLF. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); if (row.some((f) => f !== "")) rows.push(row); }
  if (!rows.length) return [];
  const headers = rows[0].map((h) => h.replace(/^\uFEFF/, "").trim());
  return rows.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ""])));
}

/** The dashboard Payment report rows of one MID and one transaction day. */
function reportRows(csvText, mid, day) {
  return parseCsv(csvText)
    .map((r) => ({
      mid: clean(r.MID),
      transactionId: clean(r.Transaction_ID),
      transactionDay: toDay(r.Transaction_Date),
      posId: clean(r.POS_ID),
      gateway: clean(r["Bank/Gateway"]),
      paymentMode: clean(r.Payment_Mode),
      amount: paise(r.Amount),
    }))
    .filter((r) => r.mid === mid && r.transactionDay === day);
}

/* ------------------------------------------------------------------ summaries */

function groupBy(rows, key) {
  const out = {};
  for (const r of rows) {
    const k = r[key] || "(blank)";
    out[k] = out[k] || { count: 0, amount: 0 };
    out[k].count++;
    out[k].amount += r.amount;
  }
  return out;
}

const total = (rows, key = "amount") => rows.reduce((s, r) => s + r[key], 0);

/** Each field the API sent: how many rows had it filled, one example. */
function fieldReport(rawRows) {
  const fields = {};
  for (const r of rawRows) {
    for (const [k, v] of Object.entries(r)) {
      fields[k] = fields[k] || { filled: 0, example: "" };
      const s = clean(typeof v === "object" ? JSON.stringify(v) : v);
      if (s) {
        fields[k].filled++;
        if (!fields[k].example) fields[k].example = s.slice(0, 40);
      }
    }
  }
  return fields;
}

function compare(apiSales, report) {
  const api = new Map(apiSales.map((r) => [r.transactionId, r]));
  const rep = new Map(report.map((r) => [r.transactionId, r]));
  const onlyInReport = [...rep.keys()].filter((id) => !api.has(id));
  const onlyInApi = [...api.keys()].filter((id) => !rep.has(id));
  const differ = [];
  for (const [id, r] of rep) {
    const a = api.get(id);
    if (!a) continue;
    const diffs = ["amount", "posId", "gateway", "paymentMode"].filter((f) => a[f] !== r[f]);
    if (diffs.length) differ.push({ id, diffs: diffs.map((f) => `${f}: report ${f === "amount" ? rupees(r[f]) : r[f]} / api ${f === "amount" ? rupees(a[f]) : a[f]}`) });
  }
  const sideBySide = (key) => {
    const ga = groupBy(apiSales, key);
    const gr = groupBy(report, key);
    return [...new Set([...Object.keys(ga), ...Object.keys(gr)])].sort().map((k) => ({
      [key]: k,
      report_count: gr[k] ? gr[k].count : 0,
      api_count: ga[k] ? ga[k].count : 0,
      report_amount: rupees(gr[k] ? gr[k].amount : 0),
      api_amount: rupees(ga[k] ? ga[k].amount : 0),
      match: (gr[k] ? gr[k].count : 0) === (ga[k] ? ga[k].count : 0) && (gr[k] ? gr[k].amount : 0) === (ga[k] ? ga[k].amount : 0) ? "yes" : "NO",
    }));
  };
  const countMatch = apiSales.length === report.length;
  const totalMatch = total(apiSales) === total(report);
  return {
    verdict: countMatch && totalMatch && !onlyInApi.length && !onlyInReport.length && !differ.length ? "MATCH" : "DIFFERENT",
    count: { report: report.length, api: apiSales.length, match: countMatch },
    total: { report: rupees(total(report)), api: rupees(total(apiSales)), match: totalMatch },
    byGateway: sideBySide("gateway"),
    byPos: sideBySide("posId"),
    byPaymentMode: sideBySide("paymentMode"),
    onlyInReport,
    onlyInApi,
    differ,
  };
}

/* ------------------------------------------------------------------------ CLI */

function arg(name, argv = process.argv) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "") && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

async function main() {
  const mid = (arg("mid") || "").trim();
  const day = arg("date");
  const from = arg("from") || day;
  const to = arg("to") || from;
  const csvPath = arg("compare");
  const firstPage = arg("first-page") === undefined ? 1 : Number(arg("first-page"));
  if (!mid || !isDay(day) || !isDay(from) || !isDay(to) || !Number.isInteger(firstPage)) {
    console.error("usage: --mid <MID> --date YYYY-MM-DD [--from YYYY-MM-DD --to YYYY-MM-DD] [--compare report.csv] [--first-page 1]");
    process.exit(2);
  }
  const span = daysBetween(from, to) + 1;
  if (span < 1 || span > MAX_SPAN_DAYS) {
    console.error(`--from..--to must be 1 to ${MAX_SPAN_DAYS} days (got ${span})`);
    process.exit(2);
  }

  const out = (title, value) => console.log(`\n== ${title}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`);

  const creds = credentialsFor(mid);
  console.log(`Paytm settlement probe (read-only, nothing saved)`);
  console.log(`MID ${mid} | transaction date ${day} | startDate ${from} endDate ${to} | credentials from ${creds.source}`);

  const started = Date.now();
  const { rows: raw, shape, pages, ended } = await fetchAll({ mid, from, to, creds, firstPage, log: console.log });
  console.log(`  ${raw.length} row(s) in ${pages} page(s), ${((Date.now() - started) / 1000).toFixed(1)} s, ended on ${ended}`);

  out("Response shape (names and types only)", shape);
  out("Fields in the rows (filled / rows, example)", Object.fromEntries(Object.entries(fieldReport(raw)).map(([k, v]) => [k, `${v.filled}/${raw.length}  ${v.example}`])));

  const rows = raw.map(normalise);
  const unknownDate = rows.filter((r) => !r.transactionDay).length;
  if (unknownDate) console.log(`\n!! ${unknownDate} row(s) have no transaction date this probe can read - see the field list above`);

  const payoutVsTxn = {};
  for (const r of rows) {
    const k = `txn ${r.transactionDay || "?"} -> payout ${r.payoutDay || "?"}`;
    payoutVsTxn[k] = (payoutVsTxn[k] || 0) + 1;
  }
  out("Transaction date -> payout date (is startDate the payout date?)", payoutVsTxn);

  const ofDay = rows.filter((r) => r.transactionDay === day);
  out(`Rows by transaction type, transaction date ${day}`, Object.fromEntries(Object.entries(groupBy(ofDay, "transactionType")).map(([k, v]) => [k, `${v.count} rows, ${rupees(v.amount)}`])));

  const sales = ofDay.filter((r) => SALE_TYPES.has(r.transactionType) || (!r.transactionType && r.amount >= 0));
  out(`Sales (ACQUIRING) on ${day}`, {
    rows: sales.length,
    amount: rupees(total(sales)),
    commission: rupees(total(sales, "commission")),
    gst: rupees(total(sales, "gst")),
    settled: rupees(total(sales, "settledAmount")),
    blank_posId: sales.filter((r) => !r.posId).length,
    blank_utr: sales.filter((r) => !r.utrNo).length,
    by_gateway: Object.fromEntries(Object.entries(groupBy(sales, "gateway")).map(([k, v]) => [k, `${v.count} rows, ${rupees(v.amount)}`])),
    by_paymentMode: Object.fromEntries(Object.entries(groupBy(sales, "paymentMode")).map(([k, v]) => [k, `${v.count} rows, ${rupees(v.amount)}`])),
    by_posId: Object.fromEntries(Object.entries(groupBy(sales, "posId")).map(([k, v]) => [k, `${v.count} rows, ${rupees(v.amount)}`])),
  });

  if (csvPath) {
    const report = reportRows(fs.readFileSync(csvPath, "utf8"), mid, day);
    const c = compare(sales, report);
    out(`Compared with ${csvPath}: ${c.verdict}`, {
      count: c.count,
      total: c.total,
      only_in_report: `${c.onlyInReport.length}${c.onlyInReport.length ? ": " + c.onlyInReport.slice(0, 10).join(", ") : ""}`,
      only_in_api: `${c.onlyInApi.length}${c.onlyInApi.length ? ": " + c.onlyInApi.slice(0, 10).join(", ") : ""}`,
      fields_differ: c.differ.slice(0, 10),
      fields_differ_count: c.differ.length,
    });
    console.log("\nBy gateway");
    console.table(c.byGateway);
    console.log("By POS");
    console.table(c.byPos);
    console.log("By payment mode");
    console.table(c.byPaymentMode);
    if (c.onlyInReport.length && daysBetween(day, to) < MAX_SPAN_DAYS - 1) {
      console.log(`\nSome report rows are missing: if they were paid out after ${to}, re-run with a wider --to (up to ${MAX_SPAN_DAYS} days from --from).`);
    }
  }
}

module.exports = {
  envKeyForMid, credentialsFor, signToken, parseResponse, findRows, shapeOf, normalise, toDay, paise,
  fetchPage, fetchAll, parseCsv, reportRows, compare, CODE_SUCCESS, CODE_NO_RECORDS, CODE_RETRY, PAGE_SIZE,
};

if (require.main === module) {
  require("dotenv").config();
  main().catch((e) => {
    console.error(`\nFAILED: ${e.message}`);
    process.exit(1);
  });
}
