/**
 * Shelf Life Capture from a photo: reading -> form, the request sent to
 * Claude, call logging, and AI accepted / corrected on save. Uses a fake
 * client: no network, no key.
 *
 *   node --test usecase/shelf_life_photo.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const reader = require("../services/shelf_life_photo_reader");
const buildUsecase = require("./shelf_life");
const { shelfLifeFromDates } = buildUsecase;

const reading = (o) => reader.cleanReading({ mfg: "", expiry: "", best_before_value: 0, best_before_unit: "none", date_text: "", confidence: "high", photo_issue: "", ...o });

function fakeClient(reply, stop = "end_turn") {
  const calls = [];
  return {
    calls,
    messages: {
      create: async (req) => {
        calls.push(req);
        return {
          model: "claude-haiku-5-5",
          stop_reason: stop,
          usage: { input_tokens: 1600, output_tokens: 300 },
          content: [{ type: "text", text: JSON.stringify(reply) }],
        };
      },
    },
  };
}

function fakeRepo() {
  const rows = [];
  const calls = [];
  return {
    rows,
    calls,
    findExisting: async (r) => rows.find((x) => x.item_code === r.item_code) || null,
    insert: async (r) => {
      rows.push({ ...r, id: rows.length + 1 });
      return rows.length;
    },
    getById: async (id) => rows.find((x) => x.id === id) || null,
    update: async () => 1,
    insertAiCall: async (c) => {
      calls.push({ ...c, id: calls.length + 1 });
      return calls.length;
    },
    getAiCall: async (id) => calls.find((c) => c.id === Number(id)) || null,
  };
}
const items = { repo: { getItem: async (id) => ({ product_id: id, de_name: "TEST ITEM" }) } };

describe("shelf life photo reader", () => {
  it("cleans dates: keeps real YYYY-MM-DD / YYYY-MM, drops the rest", () => {
    assert.equal(reader.cleanDate("2026-08-05"), "2026-08-05");
    assert.equal(reader.cleanDate("2026-08"), "2026-08");
    assert.equal(reader.cleanDate("2027-02-30"), "");
    assert.equal(reader.cleanDate("2026-13"), "");
    assert.equal(reader.cleanDate("05/08/26"), "");
  });

  it("a printed best-before period wins over the dates", () => {
    const r = reading({ mfg: "2026-03-12", best_before_value: 9, best_before_unit: "months" });
    assert.deepEqual(reader.toForm(r, shelfLifeFromDates), { source: "best_before", value: 9, unit: "months" });
  });

  it("MFG + expiry become dates, by day or by month", () => {
    assert.deepEqual(reader.toForm(reading({ mfg: "2026-10-01", expiry: "2027-03-30" }), shelfLifeFromDates), {
      source: "dates", precision: "day", mfg: "2026-10-01", expiry: "2027-03-30",
    });
    assert.deepEqual(reader.toForm(reading({ mfg: "2026-10", expiry: "2027-07" }), shelfLifeFromDates), {
      source: "dates", precision: "month", mfg: "2026-10", expiry: "2027-07",
    });
    // One with a day, one without: compared by month.
    assert.deepEqual(reader.toForm(reading({ mfg: "2026-10-14", expiry: "2027-07" }), shelfLifeFromDates), {
      source: "dates", precision: "month", mfg: "2026-10", expiry: "2027-07",
    });
  });

  it("no form when nothing usable was read, or expiry is not after MFG", () => {
    assert.equal(reader.toForm(reading({}), shelfLifeFromDates), null);
    assert.equal(reader.toForm(reading({ mfg: "2026-10-01" }), shelfLifeFromDates), null);
    assert.equal(reader.toForm(reading({ mfg: "2027-10-01", expiry: "2026-10-01" }), shelfLifeFromDates), null);
    assert.equal(reader.toForm(reading({ best_before_value: 9, best_before_unit: "none" }), shelfLifeFromDates), null);
  });

  it("sends one image to Claude Haiku with the JSON schema, and prices the call", async () => {
    const client = fakeClient({ mfg: "2026-03-12", expiry: "", best_before_value: 9, best_before_unit: "months", date_text: "PKD 12/03/26 BB 9 MONTHS", confidence: "high", photo_issue: "" });
    const r = await reader.readDatePanel({ image: "QUJD", mediaType: "image/jpeg", today: "2026-12-20" }, client);
    const req = client.calls[0];
    assert.equal(req.model, "claude-haiku-5-5");
    assert.equal(req.output_config.format.type, "json_schema");
    assert.equal(req.messages[0].content[0].type, "image");
    assert.equal(req.messages[0].content[0].source.data, "QUJD");
    assert.match(req.messages[0].content[1].text, /2026-12-20/);
    assert.equal(r.reading.best_before_value, 9);
    assert.ok(Math.abs(r.cost_usd - (1600 * 0.1 + 300 * 0.5) / 1e6) < 1e-12);
  });

  it("net quantity: kg -> g, L -> ml; per-100g style junk and none -> null", () => {
    assert.deepEqual(reader.netQty(52, "g"), { value: 52, unit: "g" });
    assert.deepEqual(reader.netQty(1, "kg"), { value: 1000, unit: "g" });
    assert.deepEqual(reader.netQty(1.5, "l"), { value: 1500, unit: "ml" });
    assert.deepEqual(reader.netQty(200, "ml"), { value: 200, unit: "ml" });
    assert.equal(reader.netQty(0, "g"), null);
    assert.equal(reader.netQty(52, "none"), null);
    assert.deepEqual(reading({ net_quantity_value: 0.5, net_quantity_unit: "kg" }).net_qty, { value: 500, unit: "g" });
    assert.equal(reading({}).net_qty, null);
    assert.ok(reader.SCHEMA.required.includes("net_quantity_value"));
  });

  it("a refusal comes back as a retake message, not an error", async () => {
    const r = await reader.readDatePanel({ image: "QUJD", mediaType: "image/jpeg", today: "2026-12-20" }, fakeClient({}, "refusal"));
    assert.match(r.reading.photo_issue, /retake/);
    assert.equal(r.reading.confidence, "low");
  });
});

describe("shelf life photo reader over HTTP (no global fetch, as on the server)", () => {
  const axios = require("axios");
  const run = async (responses) => {
    const saved = { fetch: globalThis.fetch, Headers: globalThis.Headers, post: axios.post, key: process.env.ANTHROPIC_API_KEY };
    delete globalThis.fetch;
    delete globalThis.Headers;
    process.env.ANTHROPIC_API_KEY = "test-key";
    const sent = [];
    axios.post = async (url, body, opts) => {
      sent.push({ url, body, headers: opts.headers });
      const r = responses.shift();
      if (r.status !== 200) throw Object.assign(new Error("HTTP " + r.status), { response: { status: r.status, data: { error: { message: r.msg || "x" } } } });
      return { data: r.data };
    };
    try {
      return { result: await reader.readDatePanel({ image: "QUJD", mediaType: "image/jpeg", today: "2026-12-20" }), sent };
    } catch (error) {
      return { error, sent };
    } finally {
      globalThis.fetch = saved.fetch;
      globalThis.Headers = saved.Headers;
      axios.post = saved.post;
      if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved.key;
    }
  };
  const ok = {
    status: 200,
    data: {
      model: "claude-haiku-5-5", stop_reason: "end_turn", usage: { input_tokens: 1500, output_tokens: 200 },
      content: [{ type: "text", text: JSON.stringify({ mfg: "2026-10", expiry: "2027-07", best_before_value: 0, best_before_unit: "none", date_text: "MFG 10/26 EXP 07/27", confidence: "high", photo_issue: "" }) }],
    },
  };

  it("posts to the Messages API with the key and version headers", async () => {
    const { result, sent } = await run([ok]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "https://api.anthropic.com/v1/messages");
    assert.equal(sent[0].headers["x-api-key"], "test-key");
    assert.equal(sent[0].headers["anthropic-version"], "2026-10-21");
    assert.equal(sent[0].body.model, "claude-haiku-5-5");
    assert.equal(result.reading.expiry, "2027-07");
  });

  it("retries an overloaded API, then gives up with a clear message", async () => {
    assert.equal((await run([{ status: 529 }, ok])).result.reading.mfg, "2026-10");
    const busy = await run([{ status: 529 }, { status: 529 }, { status: 529 }]);
    assert.equal(busy.error.status, 503);
    assert.equal(busy.sent.length, 3);
  });

  it("a bad request is not retried and comes back as 502", async () => {
    const bad = await run([{ status: 400, msg: "model not found" }]);
    assert.equal(bad.error.status, 502);
    assert.equal(bad.sent.length, 1);
  });
});

describe("shelf life usecase with photo", () => {
  const stubReader = (raw) => ({
    isConfigured: () => true,
    toForm: reader.toForm,
    readDatePanel: async () => ({ reading: reader.cleanReading(raw), model: "claude-haiku-5-5", usage: { input_tokens: 10, output_tokens: 5 }, cost_usd: 0.0000035, latency_ms: 900 }),
  });

  it("is off without a reader or key", async () => {
    assert.equal(buildUsecase(fakeRepo(), items).photoEnabled(), false);
    const off = { ...stubReader({}), isConfigured: () => false };
    const U = buildUsecase(fakeRepo(), items, off);
    assert.equal(U.photoEnabled(), false);
    await assert.rejects(U.readPhoto({ image: "QUJD" }, 1, 7), (e) => e.status === 503);
  });

  it("logs the call (no photo) and returns the form; accepted when saved as read", async () => {
    const repo = fakeRepo();
    const U = buildUsecase(repo, items, stubReader({ mfg: "2026-10-01", expiry: "2027-03-30", best_before_value: 0, best_before_unit: "none", date_text: "MFD 01/10/26 EXP 30/03/27", confidence: "high", photo_issue: "" }));
    const out = await U.readPhoto({ image: "QUJD", media_type: "image/jpeg" }, 3, 7);
    assert.deepEqual(out.form, { source: "dates", precision: "day", mfg: "2026-10-01", expiry: "2027-03-30" });
    assert.equal(out.ai_call_id, 1);
    assert.equal(repo.calls[0].purpose, "shelf_life");
    assert.equal(repo.calls[0].employee_id, 7);
    assert.ok(!repo.calls[0].result_json.includes("QUJD"), "photo is not stored");

    const saved = await U.save({ item_code: 100001, capture_mode: "barcode", ...out.form, ai_call_id: out.ai_call_id }, 3, 7);
    assert.equal(saved.entry.date_source, "ai_accepted");
    assert.equal(saved.entry.ai_call_id, 1);
  });

  it("corrected when staff change the value; typed without a reading", async () => {
    const repo = fakeRepo();
    const U = buildUsecase(repo, items, stubReader({ mfg: "", expiry: "", best_before_value: 9, best_before_unit: "months", date_text: "", confidence: "medium", photo_issue: "" }));
    const out = await U.readPhoto({ image: "QUJD" }, 3, 7);
    const a = await U.save({ item_code: 1, capture_mode: "barcode", source: "best_before", value: 6, unit: "months", ai_call_id: out.ai_call_id }, 3, 7);
    assert.equal(a.entry.date_source, "ai_corrected");
    const b = await U.save({ item_code: 2, capture_mode: "barcode", source: "best_before", value: 6, unit: "months" }, 3, 7);
    assert.equal(b.entry.date_source, "typed");
    assert.equal(b.entry.ai_call_id, null);
  });

  it("returns the net quantity read, and saves it when sent", async () => {
    const repo = fakeRepo();
    const U = buildUsecase(repo, items, stubReader({ best_before_value: 4, best_before_unit: "months", confidence: "high", net_quantity_value: 52, net_quantity_unit: "g" }));
    const out = await U.readPhoto({ image: "QUJD" }, 3, 7);
    assert.deepEqual(out.net_qty, { value: 52, unit: "g" });
    const a = await U.save({ item_code: 5, capture_mode: "barcode", ...out.form, net_qty: 52, net_qty_unit: "g", ai_call_id: out.ai_call_id }, 3, 7);
    assert.equal(a.entry.net_qty, 52);
    assert.equal(a.entry.net_qty_unit, "g");
    assert.equal(a.entry.date_source, "ai_accepted");
    const b = await U.save({ item_code: 6, capture_mode: "barcode", source: "best_before", value: 4, unit: "months" }, 3, 7);
    assert.equal(b.entry.net_qty, null);
  });

  it("no shelf life in the photo: form null with a retake hint", async () => {
    const U = buildUsecase(fakeRepo(), items, stubReader({ confidence: "low" }));
    const out = await U.readPhoto({ image: "QUJD" }, 3, 7);
    assert.equal(out.form, null);
    assert.ok(out.photo_issue);
  });
});
