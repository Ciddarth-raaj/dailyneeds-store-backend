/**
 * Debit notes RetailPilot changed or cancelled after approval, as real SQL.
 *
 *   RP_TEST_MYSQL=mysql://user:pass@localhost/scratch_db \
 *     node --test repository/debit_note_retailpilot_change.mysql.test.js
 *
 * SKIPPED unless RP_TEST_MYSQL names a SCRATCH database: it drops and
 * creates its tables. The change table comes from its migration file.
 */
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const URL = process.env.RP_TEST_MYSQL;
const migration = ["20270221120000-debit-note-retailpilot-change", "20270222120000-retailpilot-check"]
  .map((m) => fs.readFileSync(path.join(__dirname, `../migrations/mysql/migrations/sqls/${m}-up.sql`), "utf8"))
  .join("\n");
const overlay = ["mmh_dist_bill_dt date NULL", "mmh_dist_bill_no varchar(50) NULL"].join(", ");
const SCHEMA = `
  SET FOREIGN_KEY_CHECKS = 0;
  DROP TABLE IF EXISTS debit_note, debit_note_internal, debit_note_tally_response, debit_note_retailpilot_change, retailpilot_check,
    purchase, purchase_internal, purchase_tally_response, gst_tally_purchase, gst_tally_purchase_internal, outlets;
  SET FOREIGN_KEY_CHECKS = 1;
  CREATE TABLE outlets (outlet_id INT PRIMARY KEY, outlet_name VARCHAR(100));
  INSERT INTO outlets VALUES (2, 'Warehouse');
  CREATE TABLE debit_note (
    debit_note_id int NOT NULL AUTO_INCREMENT PRIMARY KEY, store_id int NOT NULL, mprh_pr_no varchar(20) NOT NULL,
    mprh_pr_refno varchar(20) NOT NULL, mprh_pr_dt date NOT NULL, mprh_dist_code varchar(20) NOT NULL,
    supplier_id varchar(20) NOT NULL, supplier_name varchar(100) NOT NULL, supplier_gstn varchar(20) NOT NULL,
    tot_sgst_amt decimal(10,2) NOT NULL, tot_cgst_amt decimal(10,2) NOT NULL, tot_igst_amt decimal(10,2) NOT NULL,
    tot_gst_cess_amt decimal(10,2) NOT NULL, tot_item_qty decimal(10,2) NOT NULL, tot_item_value decimal(10,2) NOT NULL,
    ts bigint NOT NULL, sgst json NOT NULL, cgst json NOT NULL, igst json NOT NULL, cess json NOT NULL,
    has_updated tinyint(1) NOT NULL DEFAULT 0, is_approved tinyint(1) NOT NULL DEFAULT 0,
    created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE debit_note_internal (
    debit_note_id bigint NOT NULL PRIMARY KEY, scheme_difference decimal(10,2), narration text, tcs_value decimal(10,2) NOT NULL DEFAULT 0,
    total_amount decimal(10,2) NOT NULL, mmh_mrc_refno varchar(100) NOT NULL, round_off float NOT NULL DEFAULT 0,
    filled_by_sync tinyint(1) NOT NULL DEFAULT 0);
  CREATE TABLE debit_note_tally_response (
    MasterID varchar(200) NOT NULL, debit_note_id bigint NULL, VoucherNo varchar(100) NOT NULL, InvoiceValue float NOT NULL,
    SupplierName text NOT NULL, CostCentre varchar(100) NOT NULL);
  CREATE TABLE purchase (purchase_id bigint PRIMARY KEY, retail_outlet_id int, mmh_mrc_refno varchar(50), ${overlay});
  CREATE TABLE purchase_internal (purchase_id bigint PRIMARY KEY);
  CREATE TABLE purchase_tally_response (purchase_id bigint PRIMARY KEY, MasterID varchar(200));
  CREATE TABLE gst_tally_purchase (gst_tally_purchase_id bigint PRIMARY KEY, master_id varchar(200), ${overlay});
  CREATE TABLE gst_tally_purchase_internal (gst_tally_purchase_id bigint PRIMARY KEY);
`;

const row = (over = {}) => ({
  recon_slug: "REC-A", seq: 1700, fy: 2026, status: "SUBMITTED", discrepancy_type: "QTY_MISMATCH", store_id: "9rJMC",
  supplier_id: "V1", supplier_name: "A Supplier", supplier_gstn: "34AAAAA0000A1Z5", invoice_seq: 8000,
  created_at: "2026-12-14T19:07:58+05:30", cgst_rate: 2.5, sgst_rate: 2.5, igst_rate: 0, cess_rate: 0,
  taxable: 1000, line_value: 1050, qty: 10, unrated_lines: 0, ...over,
});

describe("debit notes changed in RetailPilot after approval", { skip: !URL && "RP_TEST_MYSQL is not set" }, () => {
  let db, q, repo, rows, sync;
  const ACCOUNTS = { user_id: 41, employee_id: 501 };
  const one = async (slug) => (await q("SELECT * FROM debit_note WHERE mprh_pr_no = ?", [slug]))[0];
  const shown = async (slug) => (await repo.getAll({})).data.find((d) => d.mprh_pr_no === slug).retailpilot_change;
  const run = (opts) => sync.run(opts);
  const saveAndApprove = async (id) => {
    await q("UPDATE debit_note_internal SET filled_by_sync = 0 WHERE debit_note_id = ?", [id]);
    await repo.updateFlags(id, { is_approved: true });
  };

  before(async () => {
    const mysql = require("mysql");
    db = mysql.createConnection(`${URL}?multipleStatements=true&supportBigNumbers=true&bigNumberStrings=true`);
    q = (sql, p = []) => new Promise((ok, no) => db.query(sql, p, (e, r) => (e ? no(e) : ok(r))));
    await q(SCHEMA);
    await q(migration);
    repo = require("./debit_note")(db);
    sync = require("../usecase/retailpilot_debit_note_sync")(
      { isConfigured: () => true, queryAll: async () => rows }, repo, { debitNoteLookbackDays: 90 }, async () => ({ "9rJMC": 2 })
    );
  });
  after(() => db && db.end());

  it("a pending debit note is updated by the sync, with no flag", async () => {
    rows = [row()];
    assert.equal((await run()).inserted, 1);
    rows = [row({ taxable: 1100, line_value: 1155 })];
    const r = await run();
    assert.deepEqual([r.updated, r.changed_after_approval], [1, []]);
    assert.equal(await shown("REC-A"), null);
  });

  it("approved, then changed: flagged with old and new values, the debit note untouched, a dry run writes nothing", async () => {
    const { debit_note_id: id } = await one("REC-A");
    await saveAndApprove(id);
    assert.deepEqual((await run()).changed_after_approval, []);
    const before = await one("REC-A");
    rows = [row({ taxable: 900, line_value: 945 })];
    assert.equal((await run({ dryRun: true })).changed_after_approval.length, 1);
    assert.equal(await shown("REC-A"), null);
    const r = await run();
    assert.deepEqual([r.approved_untouched, r.changed_after_approval[0].refno], [1, "1700"]);
    assert.deepEqual((await shown("REC-A")).changes, [
      { field: "Debit note value", type: "amount", from: 1155, to: 945 },
      { field: "Taxable 5%", type: "amount", from: 1100, to: 900 },
      { field: "Total GST", type: "amount", from: 55, to: 45 },
    ]);
    assert.deepEqual(await one("REC-A"), before);
    assert.equal((await repo.getAll({ retailpilot_changed: true })).data.length, 1);
    await run();
    assert.equal(Number((await q("SELECT COUNT(*) n FROM debit_note_retailpilot_change"))[0].n), 1);
  });

  it("in Tally: stays until marked, refuses an outdated view, records who, and only a later change reopens it", async () => {
    const { debit_note_id: id } = await one("REC-A");
    await q("INSERT INTO debit_note_tally_response VALUES (?, ?, '1700', 1155, 'A', 'Warehouse')", [`${id}-purchase-entry`, id]);
    await run();
    const stale = (await shown("REC-A")).fingerprint;
    rows = [row({ taxable: 800, line_value: 840 })];
    await run();
    assert.equal((await repo.resolveRetailPilotChange(id, stale, ACCOUNTS)).code, 409);
    assert.equal((await repo.resolveRetailPilotChange(id, (await shown("REC-A")).fingerprint, ACCOUNTS)).code, 200);
    const [rec] = await q("SELECT * FROM debit_note_retailpilot_change WHERE debit_note_id = ?", [id]);
    assert.equal(rec.resolved_by_employee_id, 501);
    assert.ok(rec.resolved_at);
    assert.deepEqual((await run()).changed_after_approval, []);
    assert.equal((await repo.resolveRetailPilotChange(id, stale, ACCOUNTS)).code, 404);
    rows = [row({ taxable: 700, line_value: 735 })];
    assert.equal((await run()).changed_after_approval[0].changes[0].from, 840);
  });

  it("cancelled in RetailPilot: flagged whether pending, approved or in Tally; never imported if it was not here", async () => {
    rows = [row({ recon_slug: "REC-P", seq: 1706 })];
    await run();
    rows = [
      row({ status: "CANCELLED", taxable: 700, line_value: 735 }),
      row({ recon_slug: "REC-P", seq: 1706, status: "CANCELLED" }),
      row({ recon_slug: "REC-NEVER", seq: 1726, status: "CANCELLED" }),
    ];
    const r = await run();
    assert.deepEqual(r.changed_after_approval.map((c) => c.refno), ["1700", "1706"]);
    for (const slug of ["REC-A", "REC-P"]) {
      assert.deepEqual((await shown(slug)).changes, [{ field: "Status", type: "text", from: "Active", to: "CANCELLED" }]);
    }
    assert.equal(await one("REC-NEVER"), undefined);
    const p = await one("REC-P");
    await repo.resolveRetailPilotChange(p.debit_note_id, (await shown("REC-P")).fingerprint, ACCOUNTS);
    await run();
    assert.equal(await shown("REC-P"), null);
  });

  it("saved by Accounts: flagged; corrected here to RetailPilot's values, the flag goes on the next sync", async () => {
    rows = [row({ recon_slug: "REC-S", seq: 1800 })];
    await run();
    const { debit_note_id: id } = await one("REC-S");
    await saveAndApprove(id);
    await repo.updateFlags(id, { is_approved: false });
    rows = [row({ recon_slug: "REC-S", seq: 1800, taxable: 900 })];
    const r = await run();
    assert.deepEqual([r.kept_for_accounts, r.changed_after_approval.length], [1, 1]);
    const lines = '[{"PERC":2.5,"TAXABLE":900,"VALUE":22.5}]';
    await q("UPDATE debit_note SET sgst = ?, cgst = ?, tot_sgst_amt = 22.5, tot_cgst_amt = 22.5 WHERE debit_note_id = ?", [lines, lines, id]);
    assert.deepEqual((await run()).changed_after_approval, []);
    assert.equal(await shown("REC-S"), null);
  });

  it("says when it was last checked: matching, corrected by Accounts, and cancelled", async () => {
    const check = async (slug) => (await repo.getAll({})).data.find((d) => d.mprh_pr_no === slug).retailpilot_check;
    rows = [row({ recon_slug: "REC-C", seq: 1900 })];
    await run();
    assert.ok((await check("REC-C")).checked_at);
    assert.deepEqual((await check("REC-C")).differences, []);
    await q("UPDATE debit_note SET supplier_gstn = '34ZZZZZ0000Z1Z5' WHERE mprh_pr_no = 'REC-C'");
    assert.deepEqual((await check("REC-C")).differences.map((d) => d.field), ["Supplier GSTIN"]);
    await q("UPDATE debit_note SET supplier_gstn = '34AAAAA0000A1Z5' WHERE mprh_pr_no = 'REC-C'");
    rows = [row({ recon_slug: "REC-C", seq: 1900, status: "CANCELLED" })];
    await run();
    assert.deepEqual((await check("REC-C")).differences, [{ field: "Status", type: "text", from: "Active", to: "CANCELLED" }]);
  });
});
