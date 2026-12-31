/**
 * Supplier Payment Advice against a real MySQL, using the module's real
 * migration files. Skipped unless PA_TEST_MYSQL points at a SCRATCH database:
 *
 *   PA_TEST_MYSQL=mysql://dnds:dnds@127.0.0.1:3306/pa_scratch node --test repository/payment_advice.mysql.test.js
 *
 * It DROPS payment_advice, payment_advice_contact, permissions and
 * all_permissions in that database.
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const mysql = require("mysql");
const createRepo = require("./payment_advice");
const createUsecase = require("../usecase/payment_advice");

const URL_ = process.env.PA_TEST_MYSQL;
const MIG = path.join(__dirname, "..", "migrations", "mysql", "migrations", "sqls");

test("payment advice on MySQL", { skip: !URL_ && "set PA_TEST_MYSQL to a scratch database" }, async (t) => {
  const u = new URL(URL_);
  const pool = mysql.createPool({
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password), database: u.pathname.slice(1), multipleStatements: true,
  });
  const q = (sql, p = []) => new Promise((res, rej) => pool.query(sql, p, (e, r) => (e ? rej(e) : res(r))));
  t.after(() => pool.end());

  await q("DROP TABLE IF EXISTS payment_advice, payment_advice_contact, permissions, all_permissions");
  await q("CREATE TABLE permissions (permission_key VARCHAR(100) NOT NULL, designation_id INT NOT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE)");
  await q("CREATE TABLE all_permissions (permission_id INT AUTO_INCREMENT PRIMARY KEY, permission_key VARCHAR(45) NULL, status TINYINT NULL DEFAULT 1)");
  const up = fs.readFileSync(path.join(MIG, "20270210120000-payment-advice-up.sql"), "utf8");
  await q(up);
  await q(up); // idempotent: tables IF NOT EXISTS, permission inserts guarded
  await q(fs.readFileSync(path.join(MIG, "20270211120000-payment-advice-force-send-up.sql"), "utf8"));
  const keys = await q("SELECT permission_key FROM all_permissions ORDER BY permission_key");
  assert.deepStrictEqual(keys.map((k) => k.permission_key), ["ingest_payment_advice", "manage_payment_advice", "view_payment_advice"]);

  const repo = createRepo(pool);
  const sends = [];
  const env = { PAYMENT_ADVICE_SEND_ENABLED: "true", PAYMENT_ADVICE_START_DATE: "2026-12-07", WA_PHONE_NUMBER_ID: "1", WA_ACCESS_TOKEN: "t" };
  const uc = createUsecase(repo, {
    env, pdf: {}, renderPdf: async () => Buffer.from("x"),
    createWhatsapp: () => ({ uploadPdf: async () => "m", sendDocumentTemplate: async (a) => { sends.push(a); return `wamid.${sends.length}`; } }),
  });
  uc.kick = () => {};

  const rec = (o = {}) => ({
    source_key: "g1|Jayam Traders", voucher_no: "17066", voucher_date: "20261207", bank_date: "20261207",
    ledger_name: "Jayam Traders", amount: 148475, reference_no: "HDFCH01455987578",
    bills: [{ ref: "HAL/26-27/05341", type: "Agst Ref", amount: 148475 }], party: { address: ["No 216"], gstin: "34X" },
    tally_mobile: "6381414757", ...o,
  });
  const r1 = await uc.ingest([rec(), rec({ source_key: "g2|Old", ledger_name: "Old", bank_date: "20261130" }), rec({ source_key: "g3|NoNum", ledger_name: "NoNum", tally_mobile: null })]);
  assert.strictEqual(r1.created, 3);
  const again = await uc.ingest([rec()]);
  assert.strictEqual(again.updated, 1);
  assert.strictEqual((await q("SELECT COUNT(*) n FROM payment_advice"))[0].n, 3);

  await uc.pass();
  assert.strictEqual(sends.length, 1);
  const sent = (await q("SELECT * FROM payment_advice WHERE source_key = 'g1|Jayam Traders'"))[0];
  assert.strictEqual(sent.status, "SENT");
  assert.strictEqual(sent.wa_message_id, "wamid.1");
  assert.strictEqual(sent.claim_token, null);
  assert.deepStrictEqual(JSON.parse(sent.bills_json)[0].ref, "HAL/26-27/05341");

  // the old one stays skipped even though it is pending-eligible otherwise
  const old = (await q("SELECT status, skip_reason FROM payment_advice WHERE ledger_name='Old'"))[0];
  assert.deepStrictEqual({ ...old }, { status: "SKIPPED", skip_reason: "BEFORE_START_DATE" });

  // number set -> released -> sent
  const c = await uc.setContact({ ledger_name: "NoNum", whatsapp: "9943800000" }, 7);
  assert.strictEqual(c.released, 1);
  await uc.pass();
  assert.strictEqual(sends.length, 2);
  assert.strictEqual(sends[1].to, "919943800000");

  // webhook forward-only
  await uc.applyWebhook({ entry: [{ changes: [{ value: { statuses: [{ id: "wamid.1", status: "read", timestamp: "1765100000" }] } }] }] });
  await uc.applyWebhook({ entry: [{ changes: [{ value: { statuses: [{ id: "wamid.1", status: "delivered", timestamp: "1765100001" }] } }] }] });
  const after = (await q("SELECT status, read_at IS NOT NULL r, delivered_at IS NOT NULL d FROM payment_advice WHERE wa_message_id='wamid.1'"))[0];
  assert.deepStrictEqual({ ...after }, { status: "READ", r: 1, d: 1 });

  // a person's Send goes out even before the start date, and the next sync
  // does not re-skip it
  await uc.resend((await q("SELECT payment_advice_id id FROM payment_advice WHERE ledger_name='Old'"))[0].id);
  await uc.ingest([rec({ source_key: "g2|Old", ledger_name: "Old", bank_date: "20261130" })]);
  assert.strictEqual((await q("SELECT status FROM payment_advice WHERE ledger_name='Old'"))[0].status, "PENDING");
  await uc.pass();
  assert.strictEqual(sends.length, 3);
  assert.strictEqual((await q("SELECT status FROM payment_advice WHERE ledger_name='Old'"))[0].status, "SENT");

  // stale SENDING is closed, not re-sent
  await q("UPDATE payment_advice SET status='SENDING', claimed_at = NOW() - INTERVAL 1 HOUR WHERE ledger_name='Old'");
  assert.strictEqual(await repo.closeStaleSending(15 * 60 * 1000), 1);
  assert.strictEqual((await q("SELECT failure_code FROM payment_advice WHERE ledger_name='Old'"))[0].failure_code, "INTERRUPTED");

  // list + summary
  const list = await uc.list({ from_date: "2026-12-01", to_date: "2026-12-31", status: "READ,SENT", limit: 10 });
  assert.strictEqual(list.count, 2); // Jayam READ + NoNum SENT (Old was closed as FAILED above)
  const sum = await uc.summary({});
  assert.strictEqual(sum.summary.READ.count, 1);
  assert.strictEqual(sum.summary.FAILED.count, 1);

  const down = fs.readFileSync(path.join(MIG, "20270210120000-payment-advice-down.sql"), "utf8");
  await q(down);
  assert.strictEqual((await q("SHOW TABLES LIKE 'payment_advice%'")).length, 0);
});
