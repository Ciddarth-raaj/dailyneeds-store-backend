const axios = require("axios");

/**
 * Shelf Life Capture: read the date panel of a pack from one photo.
 *
 * The model only reports what is printed. Code turns the reading into the
 * capture form (best before N days/months/years, or the MFG and expiry
 * dates), re-validating every date; staff confirm before anything is saved.
 *
 * Kept in ONE place so a change of model is traceable: every call is logged
 * in ai_call_log with this id.
 */
const MODEL = "claude-haiku-5-5";
// USD per million tokens (Claude Haiku 5.5, prompts under 100K tokens).
const RATES = { input: 0.1, output: 0.5 };

const SCHEMA = {
  type: "object",
  properties: {
    mfg: { type: "string" },
    expiry: { type: "string" },
    best_before_value: { type: "integer" },
    best_before_unit: { type: "string", enum: ["days", "months", "years", "none"] },
    date_text: { type: "string" },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    photo_issue: { type: "string" },
    net_quantity_value: { type: "number" },
    net_quantity_unit: { type: "string", enum: ["g", "kg", "ml", "l", "none"] },
  },
  required: [
    "mfg", "expiry", "best_before_value", "best_before_unit", "date_text", "confidence", "photo_issue",
    "net_quantity_value", "net_quantity_unit",
  ],
  additionalProperties: false,
};

const SYSTEM = `You read the date panel on food and grocery packs photographed by staff of an Indian supermarket chain. They are recording each product's shelf life.

Report only what is printed. Never guess: leave a field empty ("", or 0 and "none") when it is not visible.

- mfg: the manufacturing / packed date (MFG, MFD, PKD, "Packed on", "Date of manufacture").
- expiry: the expiry, use-by or best-before DATE (EXP, USE BY, "Best before DD/MM/YY").
- Write a date as YYYY-MM-DD when the day is printed, or YYYY-MM when only month and year are printed. Do not invent a day.
- Indian packs print day-first: 05/08/26 is 5 August 2026. A two-digit year 26 is 2026. "AUG 26" or "08/26" is the month 2026-08.
- best_before_value + best_before_unit: a printed period such as "Best before 9 months from manufacture" (9, months), "Use within 180 days of packing" (180, days), "Best before 1 year" (1, years). 0 and "none" when no period is printed.
- date_text: the date lines exactly as printed, e.g. "PKD 12/03/26  BEST BEFORE 9 MONTHS FROM PACKAGING".
- confidence: high when every digit you report is sharp; medium when one digit or the year is hard to read; low when the dates are blurred, cut off, covered by glare or a sticker, or you are unsure which date is which.
- photo_issue: empty if the date panel is readable; otherwise a short instruction for staff to retake, e.g. "Dates are blurred - hold the phone closer and steady".
- net_quantity_value + net_quantity_unit: the net weight / net quantity of the pack if it is printed anywhere in the photo ("Net Wt. 52 g" -> 52, g; "NET QTY 1 kg" -> 1, kg; "500 ml" -> 500, ml; "1 L" -> 1, l). 0 and "none" when not visible. Ignore "per 100 g" nutrition figures and serving sizes.
- Ignore batch numbers, MRP and other text.`;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const UNITS = ["days", "months", "years"];

function isConfigured() {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

/**
 * The Messages API over plain HTTPS (axios). The server's Node has no global
 * fetch / Headers, which @anthropic-ai/sdk needs, so the SDK is not used here.
 * Same shape as the SDK's client.messages.create, so tests pass a fake.
 */
const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";
const RETRYABLE = [429, 500, 502, 503, 504, 529];

function apiError(status, message) {
  return Object.assign(new Error(message), { apiStatus: status });
}

const httpClient = {
  messages: {
    async create(body) {
      for (let attempt = 1; ; attempt++) {
        try {
          const res = await axios.post(API_URL, body, {
            headers: {
              "x-api-key": process.env.ANTHROPIC_API_KEY,
              "anthropic-version": API_VERSION,
              "content-type": "application/json",
            },
            timeout: 60000,
            maxBodyLength: 20 * 1024 * 1024,
          });
          return res.data;
        } catch (err) {
          const status = err.response ? err.response.status : 0;
          const detail = err.response && err.response.data && err.response.data.error ? err.response.data.error.message : err.message;
          if (attempt < 3 && (status === 0 || RETRYABLE.includes(status))) {
            await new Promise((r) => setTimeout(r, 1000 * attempt));
            continue;
          }
          throw apiError(status, detail);
        }
      }
    },
  },
};

function getClient() {
  if (!isConfigured()) {
    throw Object.assign(new Error("Photo reading is not set up on the server (ANTHROPIC_API_KEY is missing)"), { status: 503 });
  }
  return httpClient;
}

/** "YYYY-MM-DD" or "YYYY-MM" if it is a real date, else "". */
function cleanDate(value) {
  const v = String(value || "").trim();
  if (MONTH_RE.test(v)) {
    const m = Number(v.slice(5, 7));
    return m >= 1 && m <= 12 ? v : "";
  }
  if (!DAY_RE.test(v)) return "";
  const d = new Date(`${v}T00:00:00Z`);
  // Rejects 2027-02-30 and the like, which Date would silently roll over.
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : "";
}

function cleanReading(raw = {}) {
  const value = Number(raw.best_before_value);
  const unit = UNITS.includes(raw.best_before_unit) ? raw.best_before_unit : "none";
  const ok = Number.isInteger(value) && value >= 1 && value <= 36500 && unit !== "none";
  return {
    mfg: cleanDate(raw.mfg),
    expiry: cleanDate(raw.expiry),
    best_before_value: ok ? value : 0,
    best_before_unit: ok ? unit : "none",
    date_text: String(raw.date_text || "").trim().slice(0, 500),
    confidence: ["high", "medium", "low"].includes(raw.confidence) ? raw.confidence : "low",
    photo_issue: String(raw.photo_issue || "").trim().slice(0, 300),
    net_qty: netQty(raw.net_quantity_value, raw.net_quantity_unit),
  };
}

/** Net quantity in grams (g, kg) or millilitres (ml, l), or null. */
function netQty(value, unit) {
  const v = Number(value);
  const per = { g: ["g", 1], kg: ["g", 1000], ml: ["ml", 1], l: ["ml", 1000] }[unit];
  if (!per || !Number.isFinite(v) || v <= 0) return null;
  const n = Math.round(v * per[1] * 100) / 100;
  return n > 0 && n <= 1000000 ? { value: n, unit: per[0] } : null;
}

/**
 * The capture form fields for a cleaned reading, or null when the photo gave
 * no shelf life. A printed "best before N months" is the shelf life itself,
 * so it wins over working one out from the two dates.
 * `fromDates(form)` is the usecase's shelfLifeFromDates (checks expiry > MFG).
 */
function toForm(reading, fromDates) {
  if (reading.best_before_value > 0) {
    return { source: "best_before", value: reading.best_before_value, unit: reading.best_before_unit };
  }
  let { mfg, expiry } = reading;
  if (!mfg || !expiry) return null;
  // One printed with a day and one without: compare by month.
  if (mfg.length !== expiry.length) {
    mfg = mfg.slice(0, 7);
    expiry = expiry.slice(0, 7);
  }
  const form = { source: "dates", precision: mfg.length === 10 ? "day" : "month", mfg, expiry };
  return fromDates(form).error ? null : form;
}

function costUsd(usage = {}) {
  const input =
    (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
  return (input * RATES.input + (usage.output_tokens || 0) * RATES.output) / 1e6;
}

/**
 * image: base64 (no data: prefix). mediaType: image/jpeg | image/png | image/webp.
 * today: YYYY-MM-DD, so two-digit years resolve against the store's date.
 * Returns { reading, model, usage, cost_usd, latency_ms }.
 */
async function readDatePanel({ image, mediaType, today }, client = getClient()) {
  const started = Date.now();
  let response;
  try {
    response = await client.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM,
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
            { type: "text", text: `Today is ${today}. Read the dates on this pack.` },
          ],
        },
      ],
    });
  } catch (err) {
    if (err.apiStatus === undefined) throw err;
    const logger = require("../utils/logger");
    logger.Log({
      level: logger.LEVEL.ERROR,
      component: "SERVICE.SHELF_LIFE_PHOTO",
      code: "SERVICE.SHELF_LIFE_PHOTO.API",
      description: `Claude API ${err.apiStatus || "network"}: ${err.message}`,
      category: "",
      ref: {},
    });
    if (err.apiStatus === 429 || err.apiStatus === 529) {
      throw Object.assign(new Error("Photo reading is busy - try again in a minute"), { status: 503 });
    }
    throw Object.assign(new Error(`Photo reading failed (${err.apiStatus || "network"}) - type the dates instead`), { status: 502 });
  }
  const latency = Date.now() - started;
  const base = { model: response.model || MODEL, usage: response.usage || {}, cost_usd: costUsd(response.usage), latency_ms: latency };

  if (response.stop_reason === "refusal") {
    return { ...base, reading: cleanReading({ photo_issue: "The photo could not be read - retake it or type the dates" }) };
  }
  if (response.stop_reason === "max_tokens") {
    return { ...base, reading: cleanReading({ photo_issue: "The photo could not be read - retake it or type the dates" }) };
  }
  const text = (response.content || []).find((b) => b.type === "text");
  let raw = {};
  try {
    raw = text ? JSON.parse(text.text) : {};
  } catch (e) {
    raw = { photo_issue: "The photo could not be read - retake it or type the dates" };
  }
  return { ...base, reading: cleanReading(raw) };
}

module.exports = { httpClient, netQty, MODEL, RATES, SCHEMA, isConfigured, readDatePanel, cleanDate, cleanReading, toForm, costUsd };
