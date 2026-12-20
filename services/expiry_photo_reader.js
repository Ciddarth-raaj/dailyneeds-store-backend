const Anthropic = require("@anthropic-ai/sdk");
const { EXPIRY_SCAN_MODEL } = require("../constants/expiry_photo_scan");

/**
 * Expiry log from photos.
 *
 * Two model calls, with the item master lookup in between:
 *   1. readPhotos  - what is printed on the pack(s): name, brand, size, MRP,
 *                    batch, MFG and expiry dates.
 *   2. matchToItemMaster - given each read item and the candidate rows the
 *                    SQL search found, which product_id (if any) it is.
 *
 * The model only reports; dates are re-validated in code, and staff confirm
 * every row before anything is written to the expiry log.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const READ_SCHEMA = {
  type: "object",
  properties: {
    photo_issue: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          product_name: { type: "string" },
          brand: { type: "string" },
          variant: { type: "string" },
          net_quantity: { type: "string" },
          mrp: { type: "string" },
          batch_no: { type: "string" },
          mfg_date: { type: "string" },
          expiry_date: { type: "string" },
          expiry_basis: {
            type: "string",
            enum: [
              "printed_expiry",
              "printed_best_before",
              "computed_from_mfg",
              "not_found",
            ],
          },
          date_text: { type: "string" },
          confidence: { type: "number" },
          notes: { type: "string" },
        },
        required: [
          "product_name",
          "brand",
          "variant",
          "net_quantity",
          "mrp",
          "batch_no",
          "mfg_date",
          "expiry_date",
          "expiry_basis",
          "date_text",
          "confidence",
          "notes",
        ],
        additionalProperties: false,
      },
    },
  },
  required: ["photo_issue", "items"],
  additionalProperties: false,
};

const READ_SYSTEM = `You read photographs taken by staff of an Indian grocery / supermarket chain to build an expiry log.

Staff upload up to two photos. Usually photo 1 is the front of a pack (product name, brand, size) and photo 2 is the panel with the batch, MFG/PKD date and expiry / best-before. They may instead show several products, a shelf, or a handwritten or printed list of items with expiry dates. Return one entry per distinct product (product + batch) you can see; treat the front and back of the same pack as ONE product.

Report only what is printed. Leave a field as an empty string when it is not visible - never guess a product name, MRP or date.

Dates:
- Write mfg_date and expiry_date as YYYY-MM-DD.
- "EXP 08/27", "USE BY AUG 2027" or any month-only date means the LAST day of that month (2027-08-31). A two-digit year 27 means 2027.
- Indian packs print day-first (DD/MM/YY). Read 05/08/27 as 5 August 2027.
- If only "Best before N months from manufacture / packing" is printed with an MFG or PKD date, compute the expiry (MFG date plus N months, minus one day) and set expiry_basis to computed_from_mfg.
- expiry_basis is printed_expiry for EXP / USE BY / expiry dates, printed_best_before for a printed best-before date, not_found when no expiry can be determined.
- date_text is the date line exactly as printed (e.g. "PKD 12/03/26  BEST BEFORE 9 MONTHS").

mrp: the number only (e.g. "45.00"), from "MRP Rs." / "M.R.P. ₹".
net_quantity: as printed with unit, e.g. "500 g", "1 L", "200 ml".
confidence: 0 to 1, how sure you are of the product AND its expiry date together. Lower it for blurred, cut-off or glare-covered dates.
notes: anything staff should know (e.g. "expiry partly hidden by sticker").
photo_issue: empty if the photos are usable; otherwise a short instruction for a retake (e.g. "Date panel is blurred - take photo 2 closer").`;

const MATCH_SCHEMA = {
  type: "object",
  properties: {
    matches: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer" },
          product_id: { type: "integer" },
          confidence: { type: "number" },
          reason: { type: "string" },
        },
        required: ["index", "product_id", "confidence", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["matches"],
  additionalProperties: false,
};

const MATCH_SYSTEM = `You match products read off pack photos to a grocery chain's item master.

For each read item you get candidate item-master rows (product_id, name, brand, size). Pick the single candidate that is the same product - same brand, same product line AND same pack size / variant. A different size or flavour is NOT a match.
If no candidate is the same product, answer product_id 0. Item-master names are often abbreviated (e.g. "AASHIRVAAD ATTA 5KG", "TATA SALT 1K") - abbreviations are fine.
confidence: 0 to 1. reason: one short line.
Return exactly one entry per read item, using its index.`;

let cachedClient = null;

function isConfigured() {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

function getClient() {
  if (!isConfigured()) {
    const err = new Error(
      "Photo reading is not set up on the server (ANTHROPIC_API_KEY is missing)"
    );
    err.code = 503;
    throw err;
  }
  if (!cachedClient) {
    cachedClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return cachedClient;
}

async function runStructured({ system, content, schema, effort }) {
  const client = getClient();
  const response = await client.beta.messages.create({
    model: EXPIRY_SCAN_MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system,
    output_config: {
      effort,
      format: { type: "json_schema", schema },
    },
    messages: [{ role: "user", content }],
  });

  if (response.stop_reason === "refusal") {
    const err = new Error("The photos could not be read - please retake them");
    err.code = 422;
    throw err;
  }
  if (response.stop_reason === "max_tokens") {
    throw new Error("Photo reading was cut off - try fewer products per photo");
  }
  const textBlock = (response.content || []).find((b) => b.type === "text");
  if (!textBlock) throw new Error("No text block in model response");
  return { data: JSON.parse(textBlock.text), model: response.model };
}

function cleanDate(value) {
  const v = String(value || "").trim();
  if (!DATE_RE.test(v)) return "";
  const d = new Date(`${v}T00:00:00Z`);
  // Rejects 2027-02-30 and the like, which Date would silently roll over.
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
    ? v
    : "";
}

function cleanItem(raw) {
  const str = (v) => String(v == null ? "" : v).trim();
  const confidence = Number(raw.confidence);
  const expiry = cleanDate(raw.expiry_date);
  return {
    product_name: str(raw.product_name),
    brand: str(raw.brand),
    variant: str(raw.variant),
    net_quantity: str(raw.net_quantity),
    mrp: str(raw.mrp),
    batch_no: str(raw.batch_no),
    mfg_date: cleanDate(raw.mfg_date),
    expiry_date: expiry,
    expiry_basis: expiry ? str(raw.expiry_basis) || "printed_expiry" : "not_found",
    date_text: str(raw.date_text),
    confidence: Number.isFinite(confidence)
      ? Math.max(0, Math.min(1, confidence))
      : 0,
    notes: str(raw.notes),
  };
}

/**
 * Read up to two photos. `photos` is [{ url }] (publicly readable URLs from
 * the asset upload). `today` is YYYY-MM-DD, so two-digit years and
 * "N months from MFG" resolve against the store's date, not the model's.
 */
async function readPhotos({ photos, today }) {
  const content = [];
  photos.forEach((p, i) => {
    content.push({ type: "text", text: `Photo ${i + 1}:` });
    content.push({ type: "image", source: { type: "url", url: p.url } });
  });
  content.push({
    type: "text",
    text: `Today is ${today}. Read the expiry details from ${
      photos.length === 1 ? "this photo" : "these photos"
    }.`,
  });
  const { data, model } = await runStructured({
    system: READ_SYSTEM,
    content,
    schema: READ_SCHEMA,
    effort: "medium",
  });
  return {
    photo_issue: String(data.photo_issue || "").trim(),
    items: (data.items || []).map(cleanItem),
    model,
  };
}

function describeCandidate(c) {
  const size = [c.measure, c.measure_in].filter(Boolean).join(" ");
  return [
    `product_id ${c.product_id}`,
    c.de_name || c.de_display_name || c.gf_item_name || "",
    c.brand_name ? `brand: ${c.brand_name}` : "",
    size ? `size: ${size}` : "",
  ]
    .filter(Boolean)
    .join(" | ");
}

/**
 * items: cleaned read items. candidatesByIndex: { [index]: [row] }.
 * Returns { [index]: { product_id, confidence, reason } } where product_id is
 * one of that item's candidates or null.
 */
async function matchToItemMaster({ items, candidatesByIndex }) {
  const blocks = [];
  items.forEach((it, index) => {
    const cands = candidatesByIndex[index] || [];
    if (cands.length === 0) return;
    blocks.push(
      [
        `Read item ${index}: ${[it.brand, it.product_name, it.variant, it.net_quantity]
          .filter(Boolean)
          .join(" | ")}${it.mrp ? ` | MRP ${it.mrp}` : ""}`,
        "Candidates:",
        ...cands.map((c) => `- ${describeCandidate(c)}`),
      ].join("\n")
    );
  });
  if (blocks.length === 0) return {};

  const { data } = await runStructured({
    system: MATCH_SYSTEM,
    content: [{ type: "text", text: blocks.join("\n\n") }],
    schema: MATCH_SCHEMA,
    effort: "low",
  });

  const result = {};
  (data.matches || []).forEach((m) => {
    const index = Number(m.index);
    const cands = candidatesByIndex[index] || [];
    const pid = Number(m.product_id);
    // Only accept an id we actually offered for that item.
    const valid = cands.some((c) => Number(c.product_id) === pid);
    const confidence = Number(m.confidence);
    result[index] = {
      product_id: valid ? pid : null,
      confidence: Number.isFinite(confidence)
        ? Math.max(0, Math.min(1, confidence))
        : 0,
      reason: String(m.reason || "").trim(),
    };
  });
  return result;
}

module.exports = {
  isConfigured,
  readPhotos,
  matchToItemMaster,
  cleanDate,
  cleanItem,
  READ_SCHEMA,
  MATCH_SCHEMA,
};
