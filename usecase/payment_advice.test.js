const test = require("node:test");
const assert = require("node:assert");
const createUsecase = require("./payment_advice");
const { _internals } = require("./payment_advice");
const { verifyWebhookSignature, createWhatsappCloud } = require("../services/whatsapp_cloud");
const { normaliseMobile, inr, rupeesInWords, paymentReference } = require("../utils/payment_advice");
const crypto = require("crypto");

/** In-memory stand-in for repository/payment_advice with the same contract. */
function fakeRepo() {
  const rows = [];
  const contacts = new Map();
  let nextId = 1;
  const byId = (id) => rows.find((r) => r.payment_advice_id === id);
  return {
    rows,
    contacts,
    async getContact(n) { return contacts.get(n) || null; },
    async getContacts(names) { return new Map(names.filter((n) => contacts.has(n)).map((n) => [n, contacts.get(n)])); },
    async upsertContact(c) { contacts.set(c.ledger_name, { ...c, skip: c.skip ? 1 : 0 }); },
    async findBySourceKeys(keys) {
      return new Map(rows.filter((r) => keys.includes(r.source_key)).map((r) => [r.source_key, r]));
    },
    async insertAdvice(row) { const id = nextId++; rows.push({ ...row, payment_advice_id: id, attempts: 0 }); return id; },
    async refreshAdvice(id, row) {
      const r = byId(id);
      if (["PENDING", "NO_NUMBER", "SKIPPED"].includes(r.status)) Object.assign(r, row);
    },
    async touchSeen() {},
    async closeStaleSending() { return 0; },
    async claim(token, limit, startDate) {
      const got = rows.filter((r) => r.status === "PENDING" && (!startDate || r.bank_date >= startDate)).slice(0, limit);
      got.forEach((r) => { r.status = "SENDING"; r.claim_token = token; r.attempts += 1; });
      return got.map((r) => ({ ...r }));
    },
    async markSent(id, token, v) { const r = byId(id); if (r.claim_token === token && r.status === "SENDING") Object.assign(r, v, { status: "SENT" }); return true; },
    async markFailed(id, token, v) { const r = byId(id); if (r.claim_token === token) Object.assign(r, v, { status: "FAILED" }); },
    async markNoNumber(id) { byId(id).status = "NO_NUMBER"; },
    async markSkippedFromSending(id, token, reason) { Object.assign(byId(id), { status: "SKIPPED", skip_reason: reason }); },
    async applyDeliveryStatus(mid, status) {
      const r = rows.find((x) => x.wa_message_id === mid);
      if (!r) return;
      const rank = { SENT: 1, DELIVERED: 2, READ: 3 };
      const target = { delivered: "DELIVERED", read: "READ" }[status];
      if (target && rank[r.status] && rank[target] > rank[r.status]) r.status = target;
      if (status === "failed" && ["SENT", "DELIVERED"].includes(r.status)) r.status = "FAILED";
    },
    async getById(id) { const r = byId(id); return r ? { ...r } : null; },
    async requeue(id, from) { const r = byId(id); if (!from.includes(r.status)) return false; r.status = "PENDING"; return true; },
    async skip(id, reason) { const r = byId(id); if (!["PENDING", "NO_NUMBER", "FAILED"].includes(r.status)) return false; Object.assign(r, { status: "SKIPPED", skip_reason: reason }); return true; },
    async releaseNoNumber(n) { let k = 0; rows.forEach((r) => { if (r.ledger_name === n && r.status === "NO_NUMBER") { r.status = "PENDING"; k++; } }); return k; },
    async skipWaitingForLedger(n, reason) { let k = 0; rows.forEach((r) => { if (r.ledger_name === n && ["PENDING", "NO_NUMBER"].includes(r.status)) { Object.assign(r, { status: "SKIPPED", skip_reason: reason }); k++; } }); return k; },
  };
}

function usecaseWith(repo, env, sends = []) {
  const uc = createUsecase(repo, {
    env,
    pdf: {},
    renderPdf: async () => Buffer.from("%PDF-1.4 test"),
    createWhatsapp: () => ({
      uploadPdf: async () => "media-1",
      sendDocumentTemplate: async (args) => { sends.push(args); return `wamid.${sends.length}`; },
    }),
  });
  uc.kick = () => {}; // passes are driven explicitly in tests
  return uc;
}

const rec = (over = {}) => ({
  source_key: "guid-1|Jayam Traders",
  voucher_no: "17066",
  voucher_date: "20261207",
  bank_date: "20261207",
  ledger_name: "Jayam Traders",
  amount: 148475,
  bank_ledger: "HDFC Bank",
  payment_mode: "Inter Bank Transfer",
  reference_no: "HDFCH01455987578",
  bills: [{ ref: "HAL/26-27/05341", type: "Agst Ref", amount: 148475 }],
  party: { address: ["No 216"], gstin: "34AMVPK7364E1ZN" },
  tally_mobile: "+91 63814 14757",
  ...over,
});

const ON = { PAYMENT_ADVICE_SEND_ENABLED: "true", PAYMENT_ADVICE_START_DATE: "2026-12-07", WA_PHONE_NUMBER_ID: "1", WA_ACCESS_TOKEN: "t" };

test("helpers: numbers, money, words, reference", () => {
  assert.strictEqual(normaliseMobile("+91 98765 43210"), "919876543210");
  assert.strictEqual(normaliseMobile("098765 43210"), "919876543210");
  assert.strictEqual(normaliseMobile("0413-2221234"), "");
  assert.strictEqual(normaliseMobile("98765 43210 / 9123456780"), "919876543210");
  assert.strictEqual(inr(12345678.9), "1,23,45,678.90");
  assert.strictEqual(inr(999), "999.00");
  assert.strictEqual(rupeesInWords(125430.5), "Rupees One Lakh Twenty Five Thousand Four Hundred Thirty and Fifty Paise Only");
  assert.strictEqual(paymentReference({ reference_no: "000000000000000", voucher_no: "15746" }), "Voucher 15746");
  assert.strictEqual(paymentReference({ reference_no: "2182234903", voucher_no: "1" }), "2182234903");
});

test("ingest: start date, no bank date, no number and ready rows get the right status", async () => {
  const repo = fakeRepo();
  const uc = usecaseWith(repo, ON);
  const out = await uc.ingest([
    rec(),
    rec({ source_key: "g2|A", ledger_name: "A", bank_date: "20261201" }),
    rec({ source_key: "g3|B", ledger_name: "B", bank_date: null }),
    rec({ source_key: "g4|C", ledger_name: "C", tally_mobile: "" }),
  ]);
  assert.strictEqual(out.created, 4);
  const st = Object.fromEntries(repo.rows.map((r) => [r.ledger_name, `${r.status}/${r.skip_reason || ""}`]));
  assert.deepStrictEqual(st, {
    "Jayam Traders": "PENDING/",
    A: "SKIPPED/BEFORE_START_DATE",
    B: "SKIPPED/NOT_RECONCILED",
    C: "NO_NUMBER/",
  });
});

test("ingest twice is one row; a sent row is never rewritten", async () => {
  const repo = fakeRepo();
  const uc = usecaseWith(repo, ON);
  await uc.ingest([rec()]);
  await uc.pass();
  assert.strictEqual(repo.rows[0].status, "SENT");
  const out = await uc.ingest([rec({ amount: 1 })]);
  assert.strictEqual(repo.rows.length, 1);
  assert.strictEqual(out.unchanged, 1);
  assert.strictEqual(repo.rows[0].amount, 148475);
});

test("worker sends nothing while PAYMENT_ADVICE_SEND_ENABLED is off", async () => {
  const repo = fakeRepo();
  const sends = [];
  const uc = usecaseWith(repo, { ...ON, PAYMENT_ADVICE_SEND_ENABLED: "" }, sends);
  await uc.ingest([rec()]);
  const r = await uc.pass();
  assert.strictEqual(r.disabled, true);
  assert.strictEqual(sends.length, 0);
  assert.strictEqual(repo.rows[0].status, "PENDING");
});

test("worker: template params, number source and message id are recorded", async () => {
  const repo = fakeRepo();
  const sends = [];
  const uc = usecaseWith(repo, ON, sends);
  await uc.ingest([rec()]);
  await uc.pass();
  assert.strictEqual(sends.length, 1);
  assert.strictEqual(sends[0].to, "916381414757");
  assert.deepStrictEqual(sends[0].bodyParams, ["Jayam Traders", "1,48,475.00", "07-12-2026", "HDFCH01455987578"]);
  assert.strictEqual(sends[0].template, "payment_advice");
  const row = repo.rows[0];
  assert.strictEqual(row.status, "SENT");
  assert.strictEqual(row.number_source, "tally");
  assert.strictEqual(row.wa_message_id, "wamid.1");
});

test("a contact number wins over Tally; 'never send' skips", async () => {
  const repo = fakeRepo();
  const sends = [];
  const uc = usecaseWith(repo, ON, sends);
  await uc.setContact({ ledger_name: "Jayam Traders", whatsapp: "9943800000" }, 1);
  await uc.ingest([rec(), rec({ source_key: "x|Z", ledger_name: "Z" })]);
  await uc.setContact({ ledger_name: "Z", skip: true }, 1);
  await uc.pass();
  assert.strictEqual(sends.length, 1);
  assert.strictEqual(sends[0].to, "919943800000");
  assert.strictEqual(repo.rows.find((r) => r.ledger_name === "Z").status, "SKIPPED");
});

test("setting a number releases NO_NUMBER rows of that ledger", async () => {
  const repo = fakeRepo();
  const uc = usecaseWith(repo, ON);
  await uc.ingest([rec({ tally_mobile: null })]);
  assert.strictEqual(repo.rows[0].status, "NO_NUMBER");
  const out = await uc.setContact({ ledger_name: "Jayam Traders", whatsapp: "99438 00000" }, 1);
  assert.strictEqual(out.released, 1);
  assert.strictEqual(repo.rows[0].status, "PENDING");
  await assert.rejects(uc.setContact({ ledger_name: "Jayam Traders", whatsapp: "12345" }, 1), /valid/);
});

test("a send failure is recorded and only a person re-arms it; a sent one needs force", async () => {
  const repo = fakeRepo();
  const uc = createUsecase(repo, {
    env: ON,
    pdf: {},
    renderPdf: async () => Buffer.from("x"),
    createWhatsapp: () => ({
      uploadPdf: async () => { const e = new Error("upload: Template not found"); e.name = "WhatsappCloudError"; e.metaCode = 132001; throw e; },
      sendDocumentTemplate: async () => "never",
    }),
  });
  uc.kick = () => {};
  await uc.ingest([rec()]);
  await uc.pass();
  assert.strictEqual(repo.rows[0].status, "FAILED");
  assert.strictEqual(repo.rows[0].failure_code, "META_132001");
  await uc.ingest([rec()]); // new data does not re-arm a failure
  assert.strictEqual(repo.rows[0].status, "FAILED");
  await uc.resend(1);
  assert.strictEqual(repo.rows[0].status, "PENDING");
  repo.rows[0].status = "SENT";
  await assert.rejects(uc.resend(1), /already sent/);
  await uc.resend(1, { force: true });
  assert.strictEqual(repo.rows[0].status, "PENDING");
});

test("webhook moves forward only", async () => {
  const repo = fakeRepo();
  const uc = usecaseWith(repo, ON);
  await uc.ingest([rec()]);
  await uc.pass();
  const body = (status) => ({ entry: [{ changes: [{ value: { statuses: [{ id: "wamid.1", status, timestamp: "1765100000" }] } }] }] });
  await uc.applyWebhook(body("read"));
  assert.strictEqual(repo.rows[0].status, "READ");
  await uc.applyWebhook(body("delivered"));
  assert.strictEqual(repo.rows[0].status, "READ");
  assert.strictEqual(uc.verifyWebhook({ "hub.mode": "subscribe", "hub.verify_token": "x", "hub.challenge": "c" }), null);
  const uc2 = usecaseWith(repo, { ...ON, META_WEBHOOK_VERIFY_TOKEN: "x" });
  assert.strictEqual(uc2.verifyWebhook({ "hub.mode": "subscribe", "hub.verify_token": "x", "hub.challenge": "c" }), "c");
});

test("ingest rejects malformed records", async () => {
  const uc = usecaseWith(fakeRepo(), ON);
  await assert.rejects(uc.ingest([]), /No records/);
  await assert.rejects(uc.ingest([{ source_key: "a", ledger_name: "b", amount: 0 }]), /positive amount/);
});

test("webhook signature: valid, tampered and missing", () => {
  const raw = Buffer.from('{"a":1}');
  const sig = `sha256=${crypto.createHmac("sha256", "s3cret").update(raw).digest("hex")}`;
  assert.strictEqual(verifyWebhookSignature(raw, sig, "s3cret"), true);
  assert.strictEqual(verifyWebhookSignature(Buffer.from('{"a":2}'), sig, "s3cret"), false);
  assert.strictEqual(verifyWebhookSignature(raw, sig, ""), false);
  assert.strictEqual(verifyWebhookSignature(raw, null, "s3cret"), false);
});

test("whatsapp client: multipart upload and template payload", async () => {
  const calls = [];
  const http = {
    post: async (url, body, opts) => {
      calls.push({ url, body, opts });
      if (url.endsWith("/media")) return { data: { id: "MID" } };
      return { data: { messages: [{ id: "wamid.X" }] } };
    },
  };
  const wa = createWhatsappCloud({ phoneNumberId: "123", accessToken: "tok", http });
  const id = await wa.uploadPdf(Buffer.from("%PDF"), 'a"b.pdf');
  assert.strictEqual(id, "MID");
  const text = calls[0].body.toString();
  assert.match(calls[0].opts.headers["Content-Type"], /^multipart\/form-data; boundary=/);
  assert.match(text, /name="messaging_product"\r\n\r\nwhatsapp/);
  assert.match(text, /filename="ab.pdf"/);
  const mid = await wa.sendDocumentTemplate({ to: "91x", template: "payment_advice", language: "en", mediaId: "MID", filename: "f.pdf", bodyParams: ["a", 1] });
  assert.strictEqual(mid, "wamid.X");
  assert.strictEqual(calls[1].url, "https://graph.facebook.com/v21.0/123/messages");
  assert.deepStrictEqual(calls[1].body.template.components[1].parameters, [{ type: "text", text: "a" }, { type: "text", text: "1" }]);
  const unconfigured = createWhatsappCloud({ phoneNumberId: "", accessToken: "", http });
  await assert.rejects(unconfigured.uploadPdf(Buffer.from("x"), "f.pdf"), /not configured/);
});

test("initialStatus treats a team 'never send' as a skip even with a Tally mobile", () => {
  const st = _internals.initialStatus({ bank_date: "2026-12-08", tally_mobile: "9876543210" }, { skip: 1 }, "2026-12-07");
  assert.deepStrictEqual(st, { status: "SKIPPED", skip_reason: "CONTACT_SKIP" });
});
