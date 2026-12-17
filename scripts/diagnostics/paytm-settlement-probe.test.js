/**
 * The Paytm settlement probe without Paytm: a fake transport stands in for the API.
 *
 *   node --test scripts/diagnostics/paytm-settlement-probe.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const p = require("./paytm-settlement-probe");

const CREDS = { clientId: "client-x", secret: "s3cret-value", email: "ops@example.com" };
const NO_DELAY = [0, 0, 0];

const row = (i, extra = {}) => ({
  transactionId: `T${i}`,
  transactionType: "ACQUIRING",
  transactionDate: "2026-12-16 10:00:00",
  payoutDate: "2026-12-16 10:00:05",
  posId: "26267152",
  gateway: "HDUR",
  paymentMode: "UPI",
  amount: "100.50",
  commission: "0",
  gst: "0",
  settledAmount: "100.50",
  utrNo: "",
  ...extra,
});
const ok = (rows) => ({ status: 200, text: JSON.stringify({ head: {}, body: { resultInfo: { resultCode: "00000000", resultMsg: "Success" }, settlementList: rows } }) });
const code = (c) => ({ status: 200, text: JSON.stringify({ body: { resultInfo: { resultCode: c, resultMsg: "m" } } }) });

describe("credentials", () => {
  it("uses the MID's own set, then the shared set", () => {
    const env = {
      PAYTM_SETTLEMENT_ABC_1_CLIENT_ID: "a", PAYTM_SETTLEMENT_ABC_1_CLIENT_SECRET: "b", PAYTM_SETTLEMENT_ABC_1_EMAIL: "c",
      PAYTM_SETTLEMENT_CLIENT_ID: "x", PAYTM_SETTLEMENT_CLIENT_SECRET: "y", PAYTM_SETTLEMENT_EMAIL: "z",
    };
    assert.strictEqual(p.credentialsFor("abc-1", env).clientId, "a");
    assert.strictEqual(p.credentialsFor("OTHER", env).clientId, "x");
  });

  it("names missing variables but never prints a value", () => {
    const env = { PAYTM_SETTLEMENT_M1_CLIENT_ID: "very-secret-id" };
    assert.throws(() => p.credentialsFor("M1", env), (e) => {
      assert.match(e.message, /PAYTM_SETTLEMENT_M1_CLIENT_ID=set/);
      assert.match(e.message, /PAYTM_SETTLEMENT_M1_CLIENT_SECRET=missing/);
      assert.ok(!e.message.includes("very-secret-id"));
      return true;
    });
  });
});

describe("token", () => {
  it("is an HS256 JWT with email, iat and iss PAYTM, signed with the secret", () => {
    const t = p.signToken(CREDS, 1765880000);
    const [h, b, s] = t.split(".");
    const dec = (x) => JSON.parse(Buffer.from(x, "base64").toString());
    assert.deepStrictEqual(dec(h), { alg: "HS256", typ: "JWT" });
    assert.deepStrictEqual(dec(b), { email: "ops@example.com", iat: 1765880000, iss: "PAYTM" });
    const want = crypto.createHmac("sha256", CREDS.secret).update(`${h}.${b}`).digest("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    assert.strictEqual(s, want);
  });
});

describe("paging", () => {
  it("pages until a short page, sending the documented body and headers", async () => {
    const calls = [];
    const pages = { 1: Array.from({ length: 20 }, (_, i) => row(i)), 2: Array.from({ length: 20 }, (_, i) => row(20 + i)), 3: [row(40)] };
    const transport = async (url, headers, body) => {
      calls.push({ url, headers, body });
      return ok(pages[body.request.body.pageNum]);
    };
    const r = await p.fetchAll({ mid: "M1", from: "2026-12-16", to: "2026-12-16", creds: CREDS, transport, delays: NO_DELAY });
    assert.strictEqual(r.rows.length, 41);
    assert.strictEqual(r.pages, 3);
    assert.strictEqual(calls[0].url, "https://secure.paytmpayments.com/merchant-settlement/SettlementDetail");
    assert.deepStrictEqual(calls[0].body.request.body, { mid: "M1", startDate: "2026-12-16", endDate: "2026-12-16", pageNum: 1, pageSize: 20 });
    assert.strictEqual(calls[0].headers.clientId, "client-x");
    assert.match(calls[0].headers.Authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    assert.strictEqual(new Set(calls.map((c) => c.body.request.head.reqMsgId)).size, 3, "reqMsgId unique per call");
  });

  it("treats 10010007 as no records, not an error", async () => {
    const r = await p.fetchAll({ mid: "M1", from: "2026-12-16", to: "2026-12-16", creds: CREDS, transport: async () => code("10010007"), delays: NO_DELAY });
    assert.strictEqual(r.rows.length, 0);
    assert.match(r.ended, /10010007/);
  });

  it("stops at 10010007 after a full page", async () => {
    const transport = async (u, h, b) => (b.request.body.pageNum === 1 ? ok(Array.from({ length: 20 }, (_, i) => row(i))) : code("10010007"));
    const r = await p.fetchAll({ mid: "M1", from: "2026-12-16", to: "2026-12-16", creds: CREDS, transport, delays: NO_DELAY });
    assert.strictEqual(r.rows.length, 20);
  });

  it("retries 00000900, HTTP 5xx and network errors", async () => {
    const answers = [code("00000900"), { status: 502, text: "bad gateway" }, "throw", ok([row(1)])];
    let n = 0;
    const transport = async () => {
      const a = answers[n++];
      if (a === "throw") throw new Error("ECONNRESET");
      return a;
    };
    const r = await p.fetchAll({ mid: "M1", from: "2026-12-16", to: "2026-12-16", creds: CREDS, transport, delays: NO_DELAY });
    assert.strictEqual(r.rows.length, 1);
    assert.strictEqual(n, 4);
  });

  it("gives up after the retries", async () => {
    await assert.rejects(
      p.fetchAll({ mid: "M1", from: "2026-12-16", to: "2026-12-16", creds: CREDS, transport: async () => code("00000900"), delays: NO_DELAY }),
      /gave up after 4 attempts/
    );
  });

  it("fails loudly on any other code, and never shows the token", async () => {
    await assert.rejects(
      p.fetchAll({ mid: "M1", from: "2026-12-16", to: "2026-12-16", creds: CREDS, transport: async () => code("401"), delays: NO_DELAY }),
      (e) => {
        assert.match(e.message, /Paytm answered 401/);
        assert.ok(!e.message.includes("Bearer") && !e.message.includes(CREDS.secret) && !e.message.includes(CREDS.clientId));
        return true;
      }
    );
  });

  it("refuses to loop when pageNum is ignored", async () => {
    const same = Array.from({ length: 20 }, (_, i) => row(i));
    await assert.rejects(
      p.fetchAll({ mid: "M1", from: "2026-12-16", to: "2026-12-16", creds: CREDS, transport: async () => ok(same), delays: NO_DELAY }),
      /pageNum looks ignored/
    );
  });
});

describe("rows", () => {
  it("reads dates in the formats seen, and amounts as exact paise", () => {
    assert.strictEqual(p.toDay("2026-12-16 11:59:20"), "2026-12-16");
    assert.strictEqual(p.toDay("'2026-12-16 11:59:20'"), "2026-12-16");
    assert.strictEqual(p.toDay("16-12-2026 11:59:20"), "2026-12-16");
    assert.strictEqual(p.toDay(String(Date.parse("2026-12-15T20:00:00Z"))), "2026-12-16", "epoch ms is read in IST");
    assert.strictEqual(p.paise("286.00"), 28600);
    assert.strictEqual(p.paise("0.1") + p.paise("0.2"), 30);
  });

  it("maps differently-named fields", () => {
    const n = p.normalise({ txnId: "X", txnType: "refund", txnDate: "2026-12-16 09:00:00", TID: "P1", gatewayName: "HFPP", payMode: "DEBIT_CARD", txnAmount: "10", utr: "U1" });
    assert.strictEqual(n.transactionId, "X");
    assert.strictEqual(n.transactionType, "REFUND");
    assert.strictEqual(n.posId, "P1");
    assert.strictEqual(n.gateway, "HFPP");
    assert.strictEqual(n.amount, 1000);
    assert.strictEqual(n.utrNo, "U1");
  });
});

describe("comparison with the dashboard Payment report", () => {
  const CSV = [
    "MID,Merchant_Name,Transaction_Date,Updated_Date,POS_ID,Bank/Gateway,Payment_Mode,Amount,Transaction_ID",
    `"'M1'",'Shop','2026-12-16 11:59:20','x','26267152','HFPP','CREDIT_CARD',286.00,'T1'`,
    `"'M1'",'Shop','2026-12-16 11:59:05','x','26267157','HDUR','UPI',233.00,'T2'`,
    `"'M1'",'Shop','2026-12-17 00:01:00','x','26267157','HDUR','UPI',5.00,'T9'`,
    `"'M2'",'Other','2026-12-16 10:00:00','x','1','HDUR','UPI',7.00,'T8'`,
  ].join("\r\n");

  it("keeps only the MID and transaction day asked for, stripping Paytm's quotes", () => {
    const r = p.reportRows(CSV, "M1", "2026-12-16");
    assert.deepStrictEqual(r.map((x) => x.transactionId), ["T1", "T2"]);
    assert.strictEqual(r[0].posId, "26267152");
    assert.strictEqual(r[0].amount, 28600);
  });

  it("says MATCH when count, total, IDs and fields agree", () => {
    const report = p.reportRows(CSV, "M1", "2026-12-16");
    const api = [
      p.normalise(row(0, { transactionId: "T1", posId: "26267152", gateway: "HFPP", paymentMode: "CREDIT_CARD", amount: "286" })),
      p.normalise(row(0, { transactionId: "T2", posId: "26267157", gateway: "HDUR", paymentMode: "UPI", amount: "233.00" })),
    ];
    const c = p.compare(api, report);
    assert.strictEqual(c.verdict, "MATCH");
    assert.ok(c.byGateway.every((g) => g.match === "yes"));
  });

  it("lists missing rows and field differences", () => {
    const report = p.reportRows(CSV, "M1", "2026-12-16");
    const api = [p.normalise(row(0, { transactionId: "T1", posId: "26267152", gateway: "HDUR", paymentMode: "CREDIT_CARD", amount: "286" }))];
    const c = p.compare(api, report);
    assert.strictEqual(c.verdict, "DIFFERENT");
    assert.deepStrictEqual(c.onlyInReport, ["T2"]);
    assert.match(c.differ[0].diffs[0], /gateway: report HFPP \/ api HDUR/);
  });
});
