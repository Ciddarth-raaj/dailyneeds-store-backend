/**
 * RETAILPILOT PURCHASE SYNC, AS REAL SQL - the three migrations over the
 * deployed purchase schema with GoFrugal history in it, then the real
 * repositories and usecases: import, re-sync, Accounts' corrections,
 * approval, the Tally export, Tally responses and their deletion.
 *
 *   RP_TEST_MYSQL=mysql://user:pass@localhost/scratch_db \
 *     node --test repository/retailpilot_purchase.mysql.test.js
 *
 * SKIPPED unless `RP_TEST_MYSQL` names a SCRATCH database: the suite drops
 * and creates its tables. BASE_SCHEMA is `SHOW CREATE TABLE` of the
 * deployed tables (main-autodeploy ac1119d); the migration
 * FILES are run on top, so what is tested is what production runs. The
 * pool is opened as drivers/mysql.js opens it (bigNumberStrings).
 */
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const URL = process.env.RP_TEST_MYSQL;

const SQLS = path.join(__dirname, "..", "migrations/mysql/migrations/sqls");
const sqlFile = (name) => fs.readFileSync(path.join(SQLS, name), "utf8");
const MIGRATIONS = [
  "20261204120000-purchase-retailpilot-columns",
  "20261205120000-purchase-retailpilot-source",
  "20261205130000-retailpilot-purchase-sync-permission",
  "20261206120000-purchase-audit-log",
  "20270220120000-purchase-retailpilot-change",
  "20270222120000-retailpilot-check",
];

const BASE_SCHEMA = `
  SET FOREIGN_KEY_CHECKS = 0;
  DROP TABLE IF EXISTS purchase, purchase_internal, purchase_tally_response, gst_tally_purchase,
    gst_tally_purchase_internal, outlets, all_permissions, permissions, purchase_audit_log, purchase_retailpilot_change, retailpilot_check;
  SET FOREIGN_KEY_CHECKS = 1;
  CREATE TABLE outlets (outlet_id INT PRIMARY KEY, outlet_name VARCHAR(100), retailpilot_id VARCHAR(50) NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8;
  CREATE TABLE purchase (
    purchase_id bigint(20) NOT NULL AUTO_INCREMENT,
    retail_outlet_id int(11) DEFAULT NULL,
    supplier_id varchar(20) DEFAULT NULL,
    supplier_name varchar(100) DEFAULT NULL,
    supplier_gstn varchar(20) DEFAULT NULL,
    mmh_mrc_no int(11) DEFAULT NULL,
    mmh_mrc_dt date DEFAULT NULL,
    mmh_mrc_amt decimal(10,2) DEFAULT NULL,
    mmh_dist_bill_dt date DEFAULT NULL,
    mmh_dist_bill_no varchar(50) DEFAULT NULL,
    mmh_mrc_refno varchar(20) DEFAULT NULL,
    mmh_manual_disc decimal(10,2) DEFAULT NULL,
    tot_sgst_amt decimal(10,2) DEFAULT NULL,
    tot_cgst_amt decimal(10,2) DEFAULT NULL,
    tot_igst_amt decimal(10,2) DEFAULT NULL,
    tot_gst_cess_amt decimal(10,2) DEFAULT NULL,
    mmd_goods_tcs_amt decimal(10,2) DEFAULT NULL,
    ts bigint(20) DEFAULT NULL,
    sgst json DEFAULT NULL,
    cgst json DEFAULT NULL,
    igst json DEFAULT NULL,
    cess json DEFAULT NULL,
    has_updated tinyint(1) NOT NULL DEFAULT '0',
    is_approved tinyint(1) NOT NULL DEFAULT '0',
    is_new tinyint(1) NOT NULL DEFAULT '1',
    updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (purchase_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8;
  CREATE TABLE purchase_internal (
    purchase_id bigint(20) NOT NULL,
    cash_discount decimal(10,2) DEFAULT NULL,
    scheme_difference decimal(10,2) DEFAULT NULL,
    cost_difference decimal(10,2) DEFAULT NULL,
    due decimal(10,2) DEFAULT NULL,
    freight_charges decimal(10,2) DEFAULT NULL,
    round_off decimal(10,2) DEFAULT '0.00',
    jv_ledger int(11) DEFAULT NULL,
    narration text,
    supplier_credit_note decimal(10,2) NOT NULL,
    total_amount decimal(10,2) NOT NULL,
    invoice_amount decimal(10,2) NOT NULL,
    created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (purchase_id),
    CONSTRAINT purchase_internal_ibfk_1 FOREIGN KEY (purchase_id) REFERENCES purchase (purchase_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8;
  CREATE TABLE purchase_tally_response (
    MasterID varchar(200) NOT NULL,
    purchase_id bigint(20) NOT NULL,
    VoucherNo varchar(100) NOT NULL,
    InvoiceValue float NOT NULL,
    SupplierName text NOT NULL,
    CostCentre varchar(100) CHARACTER SET utf8mb4 NOT NULL,
    GSTIN varchar(50) NOT NULL,
    updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (purchase_id),
    UNIQUE KEY uq_purchase_tally_response_master_id (MasterID),
    CONSTRAINT fk_purchase_tally_response_purchase FOREIGN KEY (purchase_id) REFERENCES purchase (purchase_id) ON DELETE CASCADE ON UPDATE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8;
  CREATE TABLE gst_tally_purchase (
    gst_tally_purchase_id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
    master_id varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
    source enum('tally','system') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'tally',
    retail_outlet_id int(11) DEFAULT NULL,
    supplier_id varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    supplier_name varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    supplier_gstn varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    mmh_mrc_no int(11) DEFAULT NULL,
    mmh_mrc_dt date DEFAULT NULL,
    mmh_mrc_amt decimal(10,2) DEFAULT NULL,
    mmh_dist_bill_dt date DEFAULT NULL,
    mmh_dist_bill_no varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    mmh_mrc_refno varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
    mmh_manual_disc decimal(10,2) DEFAULT NULL,
    tot_sgst_amt decimal(10,2) DEFAULT NULL,
    tot_cgst_amt decimal(10,2) DEFAULT NULL,
    tot_igst_amt decimal(10,2) DEFAULT NULL,
    tot_gst_cess_amt decimal(10,2) DEFAULT NULL,
    mmd_goods_tcs_amt decimal(10,2) DEFAULT NULL,
    ts bigint(20) DEFAULT NULL,
    sgst json DEFAULT NULL,
    cgst json DEFAULT NULL,
    igst json DEFAULT NULL,
    cess json DEFAULT NULL,
    created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (gst_tally_purchase_id),
    UNIQUE KEY uq_gst_tally_purchase_master_id (master_id),
    KEY idx_gst_tally_purchase_refno (mmh_mrc_refno)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  CREATE TABLE gst_tally_purchase_internal (
    gst_tally_purchase_id bigint(20) unsigned NOT NULL,
    cash_discount decimal(10,2) NOT NULL DEFAULT 0, scheme_difference decimal(10,2) NOT NULL DEFAULT 0,
    cost_difference decimal(10,2) NOT NULL DEFAULT 0, due decimal(10,2) NOT NULL DEFAULT 0,
    freight_charges decimal(10,2) NOT NULL DEFAULT 0, round_off decimal(10,2) NOT NULL DEFAULT 0,
    jv_ledger int(11) DEFAULT NULL, narration text, supplier_credit_note decimal(10,2) NOT NULL DEFAULT 0,
    total_amount decimal(10,2) NOT NULL DEFAULT 0, invoice_amount decimal(10,2) NOT NULL DEFAULT 0,
    PRIMARY KEY (gst_tally_purchase_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  CREATE TABLE all_permissions (permission_id int(11) NOT NULL AUTO_INCREMENT, permission_key varchar(45) DEFAULT NULL, status tinyint(4) DEFAULT '1', PRIMARY KEY (permission_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8;
  CREATE TABLE permissions (permission_key varchar(100) NOT NULL, designation_id int(11) NOT NULL, is_active tinyint(1) NOT NULL DEFAULT '1', created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8;
`;

// Production names (CostCentre in Tally responses is the outlet name).
const OUTLETS = `
  INSERT INTO outlets VALUES
    (2, '\\tDaily Needs-Warehouse', '9rJMC'), (3, 'Daily Needs-Kathirkamam', 'huABy'),
    (4, 'Daily Needs-Vallalar Salai', 'FuUGY'), (5, 'Daily Needs-Moolakulam', 'sooWy'),
    (6, 'Daily Needs-Muthialpet', 'rnMT1'), (7, 'Daily Needs-ECR', 'kKFom');
`;

const L5 = '[{"PERC":2.5,"TAXABLE":500,"VALUE":12.5}]';
// GoFrugal history, in the deployed column types.
const HISTORY = `
  INSERT INTO purchase (purchase_id, retail_outlet_id, supplier_id, supplier_name, supplier_gstn, mmh_mrc_no, mmh_mrc_dt, mmh_mrc_amt,
    mmh_dist_bill_dt, mmh_dist_bill_no, mmh_mrc_refno, mmh_manual_disc, tot_sgst_amt, tot_cgst_amt, tot_igst_amt, tot_gst_cess_amt,
    mmd_goods_tcs_amt, ts, sgst, cgst, igst, cess, is_approved, is_new) VALUES
  (101, 2, '12345678901234567890', 'Old Supplier FY25', '34AAAAA0000A1Z5', 118000, '2025-07-01', 1050.00, '2025-06-30', 'B-1', '6372', 0, 25, 25, 0, 0, 0, 1,
     '[{"PERC":2.5,"TAXABLE":1000,"VALUE":25}]', '[{"PERC":2.5,"TAXABLE":1000,"VALUE":25}]', '[]', '[]', 1, 0),
  (102, 2, '501', 'Last GoFrugal bill', '33BBBBB0000B1Z5', 122486, '2026-10-10', 2360.00, '2026-10-09', 'B-2', '6371', 0, 0, 0, 360, 0, 0, 2,
     '[]', '[]', '[{"PERC":18,"TAXABLE":2000,"VALUE":360}]', '[]', 1, 1),
  (103, 4, '777', 'DN1 pending', '34CCCCC0000C1Z5', 122500, '2026-10-09', 525.00, '2026-10-08', 'B-3', '951', 0, 12.5, 12.5, 0, 0, 0, 3, '${L5}', '${L5}', '[]', '[]', 0, 1),
  (104, 3, '778', 'DN2 same refno', '34CCCCC0000C1Z5', 122501, '2026-10-09', 525.00, '2026-10-08', 'B-4', '951', 0, 12.5, 12.5, 0, 0, 0, 4, '${L5}', '${L5}', '[]', '[]', 1, 1),
  (105, 4, '779', 'DN1 FY25 same refno+GSTIN', '34CCCCC0000C1Z5', 99000, '2025-05-01', 525.00, '2025-05-01', 'B-5', '951', 0, 12.5, 12.5, 0, 0, 0, 5, '${L5}', '${L5}', '[]', '[]', 1, 0),
  (106, 3, '780', 'DN2 FY25 refno 533', '34DDDDD0000D1Z5', 98000, '2025-05-02', 525.00, '2025-05-02', 'B-6', '533', 0, 12.5, 12.5, 0, 0, 0, 6, '${L5}', '${L5}', '[]', '[]', 1, 0),
  (107, 4, '781', 'DN1 FY25 refno 952', '34FFFFF0000F1Z5', 97000, '2026-01-10', 525.00, '2026-01-10', 'B-7', '952', 0, 12.5, 12.5, 0, 0, 0, 7, '${L5}', '${L5}', '[]', '[]', 1, 0);
  INSERT INTO purchase_internal (purchase_id, cash_discount, scheme_difference, cost_difference, due, freight_charges, round_off, jv_ledger, narration, supplier_credit_note, total_amount, invoice_amount) VALUES
    (101,0,0,0,0,0,0,1,'',0,1050,1050), (102,0,0,0,0,0,0,1,'',0,2360,2360), (104,0,0,0,0,0,0,1,'',0,525,525), (105,0,0,0,0,0,0,1,'',0,525,525);
  INSERT INTO purchase_tally_response (MasterID, purchase_id, VoucherNo, InvoiceValue, SupplierName, CostCentre, GSTIN) VALUES
    ('101-purchase-entry', 101, '6372', 1050, 'Old Supplier FY25', '\\tDaily Needs-Warehouse', '34AAAAA0000A1Z5'),
    ('104-purchase-entry', 104, '951', 525, 'DN2 same refno', 'Daily Needs-Kathirkamam', '34CCCCC0000C1Z5'),
    ('105-purchase-entry', 105, '951', 525, 'DN1 FY25', 'Daily Needs-Vallalar Salai', '34CCCCC0000C1Z5');
  INSERT INTO gst_tally_purchase (master_id, source, retail_outlet_id, supplier_id, supplier_name, supplier_gstn, mmh_mrc_no, mmh_mrc_dt, mmh_mrc_amt,
    mmh_dist_bill_dt, mmh_dist_bill_no, mmh_mrc_refno, ts, sgst, cgst, igst, cess) VALUES
    ('101-purchase-entry', 'system', 2, '12345678901234567890', 'Old Supplier FY25', '34AAAAA0000A1Z5', 118000, '2025-07-01', 1050, '2025-06-30', 'B-1', '6372', 1,
     '[{"PERC":2.5,"TAXABLE":1000,"VALUE":25}]', '[{"PERC":2.5,"TAXABLE":1000,"VALUE":25}]', '[]', '[]');
`;

const FINGERPRINT = `
  SELECT purchase_id, retail_outlet_id, supplier_id, CAST(mmh_mrc_no AS CHAR) AS mrc_no, mmh_mrc_refno,
         DATE_FORMAT(mmh_mrc_dt, '%Y-%m-%d') AS dt, mmh_mrc_amt, is_approved, CAST(sgst AS CHAR) s, CAST(igst AS CHAR) i
  FROM purchase WHERE purchase_id BETWEEN 101 AND 107 ORDER BY purchase_id`;

/** A RetailPilot SPECTRA row (one per invoice per tax-rate set). */
const rpRow = (over = {}) => ({
  invoice_slug: "INV-A",
  supplier_invoice_id: "SUP-1",
  mrc_no: 6372,
  store_id: "9rJMC",
  supplier_id: "VEND-1",
  supplier_name: "A Supplier",
  supplier_gstn: "34AAAAA0000A1Z5",
  received_date: "2026-10-16",
  invoice_date: "2026-10-15",
  fy: 2026,
  entered_at: "2026-10-16T12:00:00+05:30",
  invoice_amount: "1050.40",
  tcs: "0",
  cgst_rate: "2.5",
  sgst_rate: "2.5",
  igst_rate: "0",
  cess_rate: "0",
  taxable: "1000",
  ...over,
});

const ROWS = {
  // ordinary bill, +0.40 round-off
  a: rpRow(),
  // Warehouse MRC 6392: k.r.candles, no GSTIN, IGST 5%
  krc: rpRow({ invoice_slug: "INV-KRC", mrc_no: 6392, supplier_name: "k.r.candles", supplier_gstn: "", cgst_rate: "0", sgst_rate: "0", igst_rate: "5", taxable: "4271.43", invoice_amount: "4485.00" }),
  // DN1 bill 271 as RetailPilot holds it: no received date, invoice date
  // 16-01-2026 (so the query's received_date is that too), entered
  // 16-10-2026 with a seq of the FY 2026-27 series. 952 is also last
  // year's DN1 bill 107 (dated 10-01-2026).
  dn1: rpRow({ invoice_slug: "INV-ouL0uNb0VjxP", store_id: "FuUGY", mrc_no: 952, supplier_name: "fresh home food", supplier_gstn: "34EEEEE0000E1Z5", supplier_invoice_id: "271", received_date: "2026-01-16", invoice_date: "2026-01-16", entered_at: "2026-10-16T16:09:20+05:30", invoice_amount: "1050.00" }),
  // large negative difference (credit taken off the bill)
  neg: rpRow({ invoice_slug: "INV-NEG", mrc_no: 6373, invoice_amount: "749.80" }),
  // zero difference
  zero: rpRow({ invoice_slug: "INV-ZERO", mrc_no: 6374, invoice_amount: "1050.00" }),
  // DN2 FY 2026-27 seq 533 (533 was used at DN2 in FY 2025-26 too)
  dn2: rpRow({ invoice_slug: "INV-DN2", store_id: "huABy", mrc_no: 533, supplier_gstn: "34DDDDD0000D1Z5", invoice_amount: "1050.00" }),
  // seq 6371 is GoFrugal's last Warehouse bill this year: a real clash
  clash: rpRow({ invoice_slug: "INV-CLASH", mrc_no: 6371 }),
  // a store no branch carries
  unknown: rpRow({ invoice_slug: "INV-UNKNOWN", store_id: "zzNew", mrc_no: 1 }),
};

describe("RetailPilot purchase sync, as SQL", { skip: !URL && "RP_TEST_MYSQL is not set" }, () => {
  let pool;
  let admin;
  let q;
  let a; // app pieces
  let spectraRows;

  const run = (opts) => a.sync.run(opts);
  const byslug = async (slug) => (await q("SELECT * FROM purchase WHERE mmh_mrc_no = ?", [slug]))[0];
  const internal = async (id) => (await q("SELECT * FROM purchase_internal WHERE purchase_id = ?", [id]))[0];
  const setRows = (...rows) => {
    spectraRows = rows;
  };

  // What the Purchase screen sends on Save (components/Purchase/PurchaseModal).
  const screenSave = async (id, edit = {}, internalEdit = {}) => {
    const p = (await a.purchaseRepo.getById(id)).data;
    const purchase = {
      purchase_id: id,
      retail_outlet_id: p.retail_outlet_id,
      supplier_id: p.supplier_id,
      supplier_name: p.supplier_name || "x",
      supplier_gstn: p.supplier_gstn,
      mmh_mrc_no: p.mmh_mrc_no,
      mmh_mrc_dt: p.mmh_mrc_dt,
      mmh_mrc_amt: p.mmh_mrc_amt,
      mmh_dist_bill_dt: p.mmh_dist_bill_dt,
      mmh_dist_bill_no: p.mmh_dist_bill_no,
      mmh_mrc_refno: p.mmh_mrc_refno,
      mmh_manual_disc: p.mmh_manual_disc,
      tot_sgst_amt: p.tot_sgst_amt,
      tot_cgst_amt: p.tot_cgst_amt,
      tot_igst_amt: p.tot_igst_amt,
      tot_gst_cess_amt: p.tot_gst_cess_amt,
      mmd_goods_tcs_amt: p.mmd_goods_tcs_amt,
      ts: p.ts,
      sgst: p.sgst,
      cgst: p.cgst,
      igst: p.igst,
      cess: p.cess,
      ...edit,
    };
    const purchaseInternal = {
      cash_discount: 0, scheme_difference: 0, cost_difference: 0, due: 0, freight_charges: 0,
      round_off: p.round_off, jv_ledger: 1, narration: "", supplier_credit_note: 0,
      total_amount: p.total_amount, invoice_amount: p.mmh_mrc_amt,
      ...internalEdit,
    };
    return a.purchaseUsecase.updatePurchaseWithInternal(purchase, purchaseInternal, false, ACCOUNTS);
  };
  const ACCOUNTS = { user_id: 41, employee_id: 501 };
  const approve = (id) => a.purchaseUsecase.updatePurchaseFlags(id, { is_approved: true, has_updated: false }, ACCOUNTS);
  const unlock = (id) => a.purchaseUsecase.updatePurchaseFlags(id, { is_approved: false, has_updated: false }, ACCOUNTS);
  const audit = (id) => q("SELECT action, actor_user_id, actor_employee_id, detail FROM purchase_audit_log WHERE purchase_id = ? ORDER BY purchase_audit_log_id", [id]);

  before(async () => {
    const mysql = require("mysql");
    admin = mysql.createConnection(`${URL}${URL.includes("?") ? "&" : "?"}multipleStatements=true`);
    q = (sql, params = []) => new Promise((resolve, reject) => admin.query(sql, params, (err, res) => (err ? reject(err) : resolve(res))));
    // The strict modes MySQL 5.7 and 8.x both default to (8.0 dropped
    // NO_AUTO_CREATE_USER, so it is left out).
    await q("SET SESSION sql_mode = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'");
    await q(BASE_SCHEMA);
    await q(OUTLETS);
    await q(HISTORY);
    a = {};
    a.historyBefore = await q(FINGERPRINT);
    for (const m of MIGRATIONS) await q(sqlFile(`${m}-up.sql`));

    // The pool the app gets (drivers/mysql.js).
    pool = mysql.createPool(`${URL}${URL.includes("?") ? "&" : "?"}connectionLimit=4&supportBigNumbers=true&bigNumberStrings=true`);
    a.purchaseRepo = require("./purchase")(pool);
    a.outletUsecase = { getOutletById: async () => [], getRetailPilotStoreMap: async () => {
      const rows = await q("SELECT outlet_id, retailpilot_id FROM outlets WHERE retailpilot_id IS NOT NULL");
      return Object.fromEntries(rows.map((r) => [r.retailpilot_id, r.outlet_id]));
    } };
    a.purchaseUsecase = require("../usecase/purchase")(a.purchaseRepo, a.outletUsecase);
    a.sync = require("../usecase/retailpilot_purchase_sync")(
      { isConfigured: () => true, queryAll: async () => spectraRows },
      a.purchaseUsecase,
      { purchaseLookbackDays: 3 },
      () => a.outletUsecase.getRetailPilotStoreMap()
    );
    a.tallyRepo = require("./purchase_tally")(pool);
    a.tallyUsecase = require("../usecase/purchase_tally")(a.tallyRepo, null);
    a.tallyExport = require("../usecase/tally")(null, a.purchaseUsecase, null, null);
  });

  after(async () => {
    if (pool) await new Promise((r) => pool.end(r));
    if (admin) admin.end();
  });

  // --------------------------------------------------------------- migrations
  it("the migrations keep every GoFrugal row as it was, and widen the columns", async () => {
    assert.deepEqual(await q(FINGERPRINT), a.historyBefore);
    const cols = await q(
      `SELECT table_name t, column_name c, column_type ty, is_nullable n FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name IN ('purchase','gst_tally_purchase')
         AND column_name IN ('mmh_mrc_no','mmh_mrc_refno','supplier_id','retailpilot_source') ORDER BY t, c`
    );
    assert.deepEqual(cols.map((r) => `${r.t || r.TABLE_NAME}.${r.c || r.COLUMN_NAME}=${r.ty || r.COLUMN_TYPE}/${r.n || r.IS_NULLABLE}`), [
      "gst_tally_purchase.mmh_mrc_no=varchar(50)/YES",
      "gst_tally_purchase.mmh_mrc_refno=varchar(50)/NO",
      "gst_tally_purchase.supplier_id=varchar(50)/YES",
      "purchase.mmh_mrc_no=varchar(50)/YES",
      "purchase.mmh_mrc_refno=varchar(50)/YES",
      "purchase.retailpilot_source=text/YES",
      "purchase.supplier_id=varchar(50)/YES",
    ]);
    const keys = await q("SELECT permission_key FROM all_permissions WHERE permission_key = 'sync_retailpilot_purchases'");
    assert.equal(keys.length, 1);
    assert.equal((await q("SELECT COUNT(*) n FROM permissions"))[0].n, 0, "granted to nobody");
  });

  // ---------------------------------------------------------- initial import
  const snapshot = async () => [
    await q("SELECT purchase_id, updated_at, ts, retailpilot_source FROM purchase ORDER BY purchase_id"),
    await q("SELECT * FROM purchase_internal ORDER BY purchase_id"),
    await q("SELECT COUNT(*) AS n FROM purchase_audit_log"),
  ];

  it("dry run before the first import: the counts the real run then reports, and nothing written", async () => {
    setRows(ROWS.a, ROWS.krc, ROWS.dn1, ROWS.neg, ROWS.zero, ROWS.dn2, ROWS.clash, ROWS.unknown);
    const before = await snapshot();
    const r = await run({ dryRun: true });
    assert.equal(r.code, 200);
    assert.equal(r.dry_run, true);
    assert.deepEqual([r.inserted, r.updated, r.unchanged, r.approved_untouched], [6, 0, 0, 0]);
    assert.equal(r.bills.length, 6);
    assert.ok(r.bills.every((b) => b.action === "inserted" && b.mrc_ref && b.invoice_slug));
    assert.deepEqual(r.skipped.map((s) => s.invoice_slug).sort(), ["INV-CLASH", "INV-UNKNOWN"]);
    assert.deepEqual(await snapshot(), before, "a dry run writes nothing");
  });

  it("initial import: new bills inserted with the full round-off; clash and unknown branch skipped", async () => {
    setRows(ROWS.a, ROWS.krc, ROWS.dn1, ROWS.neg, ROWS.zero, ROWS.dn2, ROWS.clash, ROWS.unknown);
    const r = await run();
    assert.equal(r.code, 200);
    assert.deepEqual([r.inserted, r.updated, r.unchanged, r.approved_untouched], [6, 0, 0, 0]);
    assert.deepEqual(r.skipped.map((s) => s.invoice_slug).sort(), ["INV-CLASH", "INV-UNKNOWN"]);
    assert.deepEqual(
      r.discrepancies.map((d) => `${d.invoice_slug}:${d.code}`).sort(),
      ["INV-KRC:UNREGISTERED_SUPPLIER_TAX", "INV-ouL0uNb0VjxP:MRC_DATE_OUTSIDE_SERIES_FY"]
    );
    assert.ok(await byslug("INV-ouL0uNb0VjxP"), "bill 271 imported, not skipped against last year's DN1 952");

    const roundOff = {};
    for (const slug of ["INV-A", "INV-KRC", "INV-NEG", "INV-ZERO"]) {
      const p = await byslug(slug);
      const i = await internal(p.purchase_id);
      roundOff[slug] = [Number(i.round_off), Number(i.total_amount)];
      assert.ok(p.retailpilot_source, "the sync's values are kept for later merges");
    }
    assert.deepEqual(roundOff, {
      "INV-A": [0.4, 1050.4],
      "INV-KRC": [4485, 4485], // nothing hidden: approval is what is blocked
      "INV-NEG": [-300.2, 749.8],
      "INV-ZERO": [0, 1050],
    });
    const krc = await byslug("INV-KRC");
    assert.equal(krc.mmh_mrc_refno, "6392");
    assert.equal(krc.retail_outlet_id, 2);
    assert.equal(krc.supplier_gstn, "", "unregistered: GSTIN stays blank");
    assert.deepEqual(JSON.parse(krc.igst), [{ PERC: 5, TAXABLE: 4271.43, VALUE: 213.57 }], "RetailPilot's IGST imported as it is");
    const shown = (await a.purchaseRepo.getById(krc.purchase_id)).data;
    assert.equal(shown.retailpilot, true);
    assert.ok(shown.discrepancies.some((d) => d.code === "ROUND_OFF_PREFILLED" && d.severity === "info"), "pre-filled round-off is shown as not confirmed");
    assert.deepEqual(await q(FINGERPRINT), a.historyBefore, "GoFrugal history untouched (6372 of FY 2025-26 included)");
  });

  it("repeated import: nothing written", async () => {
    const before = await q("SELECT purchase_id, updated_at, ts FROM purchase ORDER BY purchase_id");
    const r = await run();
    assert.deepEqual([r.inserted, r.updated, r.unchanged], [0, 0, 6]);
    assert.deepEqual(await q("SELECT purchase_id, updated_at, ts FROM purchase ORDER BY purchase_id"), before);
  });

  // ----------------------------------------------------------- round-off
  it("RetailPilot changes an untouched bill: values and the sync's own round-off follow", async () => {
    setRows({ ...ROWS.a, invoice_amount: "1051.00" });
    const before = await snapshot();
    const dry = await run({ dryRun: true });
    assert.deepEqual([dry.inserted, dry.updated, dry.unchanged], [0, 1, 0], "dry run sees the change");
    assert.deepEqual(await snapshot(), before, "and writes nothing");
    const r = await run();
    assert.equal(r.updated, 1);
    assert.deepEqual(r.bills.map((b) => `${b.invoice_slug}:${b.action}`), ["INV-A:updated"]);
    const p = await byslug("INV-A");
    assert.equal(Number(p.mmh_mrc_amt), 1051);
    assert.deepEqual([Number((await internal(p.purchase_id)).round_off)], [1]);
  });

  it("a round-off Accounts saved unchanged is confirmed: the sync stops refreshing it", async () => {
    const p = await byslug("INV-ZERO");
    setRows({ ...ROWS.zero, invoice_amount: "1050.50" });
    await run();
    assert.equal(Number((await internal(p.purchase_id)).round_off), 0.5, "still the sync's: refreshed");
    assert.equal((await screenSave(p.purchase_id)).code, 200);
    assert.ok(!(await a.purchaseRepo.getById(p.purchase_id)).data.discrepancies.some((d) => d.code === "ROUND_OFF_PREFILLED"));
    setRows({ ...ROWS.zero, invoice_amount: "1051.00" });
    await run();
    assert.equal(Number((await internal(p.purchase_id)).round_off), 0.5, "confirmed by Accounts: kept");
  });

  it("manual override: Accounts' round-off is never overwritten by a later sync", async () => {
    const p = await byslug("INV-A");
    assert.equal((await screenSave(p.purchase_id, {}, { round_off: 0.75, total_amount: 1050.75 })).code, 200);
    setRows({ ...ROWS.a, invoice_amount: "1052.00" });
    const r = await run();
    assert.equal(r.updated, 1);
    const after = await byslug("INV-A");
    assert.equal(Number(after.mmh_mrc_amt), 1052, "the bill amount still follows RetailPilot");
    assert.equal(Number((await internal(p.purchase_id)).round_off), 0.75, "Accounts' round-off stays");
  });

  // ------------------------------------------------- Accounts' corrections
  it("k.r.candles (unregistered, IGST 5%): approval refused until Accounts review the tax - not because the GSTIN is blank", async () => {
    const p = await byslug("INV-KRC");
    const refused = await approve(p.purchase_id);
    assert.equal(refused.code, 409);
    assert.match(refused.msg, /Unregistered supplier \(no GSTIN\) with GST on the bill: IGST 5%/);
    assert.equal((await byslug("INV-KRC")).is_approved, 0);
  });

  it("Accounts enter it as an unregistered purchase without input tax (nil-rated); GSTIN stays blank; approval goes through", async () => {
    const p = await byslug("INV-KRC");
    const nil = [{ PERC: 0, TAXABLE: 4485, VALUE: "0.00" }];
    const saved = await screenSave(
      p.purchase_id,
      { supplier_gstn: "", sgst: nil, cgst: nil, igst: [], tot_sgst_amt: 0, tot_cgst_amt: 0, tot_igst_amt: 0 },
      { round_off: 0, total_amount: 4485 }
    );
    assert.equal(saved.code, 200);
    assert.deepEqual((await a.purchaseRepo.getById(p.purchase_id)).data.discrepancies, []);
    assert.equal((await approve(p.purchase_id)).code, 200);

    const log = await audit(p.purchase_id);
    assert.deepEqual(log.map((l) => l.action), ["accounts_correction", "approved"]);
    assert.equal(log[0].actor_employee_id, 501);
    const changes = JSON.parse(log[0].detail).changes;
    assert.ok(changes.tax && changes.round_off, Object.keys(changes).join(","));
    assert.equal(changes.round_off.from, 4485);
    assert.equal(changes.round_off.to, 0);
    assert.ok(!changes.supplier_gstn, "GSTIN not changed");
    const source = JSON.parse((await byslug("INV-KRC")).retailpilot_source);
    assert.match(source.fields.tax, /"igst":\[\[5,4271\.43,213\.57\]\]/, "RetailPilot's original tax is still on record");
  });

  it("Tally export of the reviewed bill: no GSTIN, nil-rated local purchase, no input tax, bill date as ReferenceDate", async () => {
    const out = (await a.tallyExport.getPurchase("10-01-2026", "10-31-2026")).data;
    const v = out.find((e) => e.VoucherNumber === "6392" && /purchase-entry/.test(e.MasterID));
    assert.ok(v, "the approved bill is exported");
    assert.equal(v.BuyerGSTIN, "");
    assert.equal(v.BuyerGSTRegistrationType, "", "not presented as registered");
    assert.equal(v.VoucherType, "Purchase", "Warehouse voucher type");
    assert.equal(v.VoucherDate, "20261016", "voucher date = MRC date");
    assert.equal(v.Reference, "SUP-1", "supplier bill number");
    assert.equal(v.ReferenceDate, "20261015", "supplier bill date");
    assert.equal(Number(v.Voucher_Total), 4485);
    const ledgers = v.ledgerentries.map((l) => `${l.LedgerName}=${l.LedgerAmount}`);
    assert.ok(ledgers.includes("Local GST Purchase Nil Rated=4485.00"), ledgers.join(", "));
    assert.ok(!ledgers.some((n) => /INPUT|IGST/.test(n)), "no input tax claimed");
    assert.ok(!out.some((e) => e.VoucherNumber === "6372" && e.BuyerGSTIN === "34AAAAA0000A1Z5" && /101-/.test(e.MasterID)), "pushed GoFrugal bill not re-exported");
  });

  it("an approved bill is frozen: a RetailPilot change does not touch it", async () => {
    const before = await byslug("INV-KRC");
    setRows({ ...ROWS.krc, invoice_amount: "4500.00" });
    const r = await run();
    assert.equal(r.approved_untouched, 1);
    const after = await byslug("INV-KRC");
    assert.deepEqual(after, before);
  });

  it("unlocked again, a re-sync keeps Accounts' tax although RetailPilot still holds the IGST, and flags RetailPilot's own changes", async () => {
    const p = await byslug("INV-KRC");
    await unlock(p.purchase_id);
    setRows({ ...ROWS.krc, invoice_amount: "4500.00" });
    let r = await run();
    assert.equal(r.updated, 1);
    let now = await byslug("INV-KRC");
    assert.equal(Number(now.mmh_mrc_amt), 4500, "RetailPilot's new amount applied");
    assert.deepEqual(JSON.parse(now.igst), [], "RetailPilot's unchanged IGST does not come back over Accounts' correction");
    assert.equal(JSON.parse(now.sgst)[0].TAXABLE, 4485);
    assert.equal(Number((await internal(p.purchase_id)).round_off), 0, "Accounts saved the round-off: kept");

    setRows({ ...ROWS.krc, invoice_amount: "4500.00", taxable: "4290.00" });
    r = await run();
    assert.deepEqual(r.corrections_kept.map((c) => [c.invoice_slug, c.fields]), [["INV-KRC", ["tax"]]]);
    now = await byslug("INV-KRC");
    assert.equal(JSON.parse(now.sgst)[0].TAXABLE, 4485, "Accounts' tax kept");
    const shown = (await a.purchaseRepo.getById(p.purchase_id)).data.discrepancies;
    assert.deepEqual(shown.map((d) => d.code), ["RETAILPILOT_CHANGE_NOT_APPLIED"]);
    assert.match(shown[0].message, /changed the tax after Accounts corrected it/);
  });

  it("DN1 bill 271: approval refused while the MRC date is outside its ref no's year; Accounts correct both dates", async () => {
    const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const p = await byslug("INV-ouL0uNb0VjxP");
    const shown = (await a.purchaseRepo.getById(p.purchase_id)).data;
    assert.deepEqual(shown.discrepancies.map((d) => `${d.code}:${d.severity}`), ["MRC_DATE_OUTSIDE_SERIES_FY:block"]);
    assert.equal(shown.voucher_fy, 2026, "the screen gets the series year for its live check");
    assert.equal(shown.entered_at, "2026-10-16");
    const refused = await approve(p.purchase_id);
    assert.equal(refused.code, 409);
    assert.match(refused.msg, /MRC date 2026-01-16 is in FY 2025-26, but MRC ref no 952 is numbered in the FY 2026-27 series/);

    // MRC date to the entry date: re-validated against FY 2026-27 (952 is
    // free there - 107 is FY 2025-26), the supplier bill date left for review.
    assert.equal((await screenSave(p.purchase_id, { mmh_mrc_dt: "2026-10-16" })).code, 200);
    assert.deepEqual((await a.purchaseRepo.getById(p.purchase_id)).data.discrepancies.map((d) => d.code), ["BILL_DATE_OTHER_FY"]);
    assert.equal((await screenSave(p.purchase_id, { mmh_dist_bill_dt: "2026-10-15" })).code, 200);
    assert.deepEqual((await a.purchaseRepo.getById(p.purchase_id)).data.discrepancies, []);

    setRows({ ...ROWS.dn1, invoice_amount: "1060.00" });
    await run();
    const now = await byslug("INV-ouL0uNb0VjxP");
    assert.equal(Number(now.mmh_mrc_amt), 1060, "RetailPilot's amount change applied");
    assert.equal(day(now.mmh_mrc_dt), "2026-10-16", "Accounts' MRC date kept");
    assert.equal(day(now.mmh_dist_bill_dt), "2026-10-15", "Accounts' bill date kept");
    assert.equal((await approve(p.purchase_id)).code, 200);

    const out = (await a.tallyExport.getPurchase("10-01-2026", "10-31-2026")).data;
    const v = out.find((e) => e.VoucherNumber === "952" && /purchase-entry/.test(e.MasterID) && e.VoucherType === "PurchaseDN1");
    assert.ok(v, "exported with DN1's voucher type");
    assert.equal(v.VoucherDate, "20261016", "Tally gets the corrected voucher date");
    assert.equal(v.Reference, "271");
    assert.equal(v.ReferenceDate, "20261015", "and the corrected supplier bill date, separately");
    assert.deepEqual(await q(FINGERPRINT), a.historyBefore, "last year's DN1 952 untouched");
  });

  it("moving a bill's MRC date into a year where its ref no is taken is refused; the date does not change matching", async () => {
    const p = await byslug("INV-DN2");
    const refused = await screenSave(p.purchase_id, { mmh_mrc_dt: "2025-05-03" });
    assert.equal(refused.code, 409);
    assert.match(refused.msg, /533 is already used by purchase 106/);
    const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    assert.equal(day((await byslug("INV-DN2")).mmh_mrc_dt), "2026-10-16", "nothing written");

    // RetailPilot re-dates the bill: still the same row (matched by slug), and
    // the FY 2025-26 bill 106 with ref 533 is untouched.
    setRows({ ...ROWS.dn2, received_date: "2026-10-01" });
    const r = await run();
    assert.equal(r.updated, 1);
    assert.equal((await q("SELECT COUNT(*) n FROM purchase WHERE mmh_mrc_no = 'INV-DN2'"))[0].n, 1);
    assert.deepEqual(await q(FINGERPRINT), a.historyBefore);
  });

  it("approval refuses an unresolved duplicate MRC ref no in the same branch and year", async () => {
    const p = await byslug("INV-ZERO"); // ref 6374, Warehouse, FY 2026-27
    await q(`INSERT INTO purchase (purchase_id, retail_outlet_id, supplier_id, supplier_name, supplier_gstn, mmh_mrc_no, mmh_mrc_dt, mmh_mrc_amt,
      mmh_dist_bill_dt, mmh_dist_bill_no, mmh_mrc_refno, mmh_manual_disc, tot_sgst_amt, tot_cgst_amt, tot_igst_amt, tot_gst_cess_amt,
      mmd_goods_tcs_amt, ts, sgst, cgst, igst, cess, is_approved, is_new)
      VALUES (900, 2, '9', 'Duplicate', '34AAAAA0000A1Z5', '900', '2026-09-01', 1, '2026-09-01', 'D', '6374', 0, 0, 0, 0, 0, 0, 9, '[]', '[]', '[]', '[]', 0, 1)`);
    const refused = await approve(p.purchase_id);
    assert.equal(refused.code, 409);
    assert.match(refused.msg, /6374 is also used by purchase 900/);
    await q("DELETE FROM purchase WHERE purchase_id = 900");
    assert.equal((await approve(p.purchase_id)).code, 200);
    await unlock(p.purchase_id);
  });

  it("a GoFrugal bill's approval is unchanged: the same tax finding shows for review but does not block", async () => {
    await q(`INSERT INTO purchase (purchase_id, retail_outlet_id, supplier_id, supplier_name, supplier_gstn, mmh_mrc_no, mmh_mrc_dt, mmh_mrc_amt,
      mmh_dist_bill_dt, mmh_dist_bill_no, mmh_mrc_refno, mmh_manual_disc, tot_sgst_amt, tot_cgst_amt, tot_igst_amt, tot_gst_cess_amt,
      mmd_goods_tcs_amt, ts, sgst, cgst, igst, cess, is_approved, is_new)
      VALUES (901, 5, '9', 'GoFrugal unregistered', '', '122600', '2026-10-05', 105, '2026-10-05', 'G', '800', 0, 0, 0, 5, 0, 0, 9,
      '[]', '[]', '[{"PERC":5,"TAXABLE":100,"VALUE":5}]', '[]', 0, 1)`);
    const shown = (await a.purchaseRepo.getById(901)).data;
    assert.equal(shown.retailpilot, false);
    assert.deepEqual(shown.discrepancies.map((d) => `${d.code}:${d.severity}`), ["UNREGISTERED_SUPPLIER_TAX:review"]);
    assert.equal((await approve(901)).code, 200);
    await q("DELETE FROM purchase_audit_log WHERE purchase_id = 901");
    await q("DELETE FROM purchase WHERE purchase_id = 901");
  });

  // ------------------------------------------------------------------ Tally
  it("a Tally response is linked by the MasterID the export sent, not by voucher number alone", async () => {
    // DN1 951: pending 103 (FY 26-27) and pushed 105 (FY 25-26), same GSTIN.
    assert.equal((await approve(103)).code, 200);
    const r = await a.tallyUsecase.create({
      MasterID: "103-purchase-entry", VoucherNo: "951", InvoiceValue: 525, SupplierName: "DN1 pending",
      CostCentre: "Daily Needs-Vallalar Salai", GSTIN: "34CCCCC0000C1Z5",
    });
    assert.equal(r.code, 200);
    assert.equal(String(r.purchase_id), "103");
    const resp = await q("SELECT purchase_id, MasterID FROM purchase_tally_response WHERE VoucherNo = '951' ORDER BY purchase_id");
    assert.deepEqual(resp.map((x) => `${x.purchase_id}:${x.MasterID}`), ["103:103-purchase-entry", "104:104-purchase-entry", "105:105-purchase-entry"]);
  });

  it("without a usable MasterID it narrows to the approved bill with no response; two such bills are refused", async () => {
    await q("DELETE FROM purchase_tally_response WHERE purchase_id = 103");
    const one = await a.tallyRepo.resolvePurchaseForTallyResponse({
      MasterID: "TALLY-OWN-ID", VoucherNo: "951", CostCentre: "Daily Needs-Vallalar Salai", GSTIN: "34CCCCC0000C1Z5",
    });
    assert.equal(String(one.purchaseId), "103", "105 (other year) already has its response");

    await q("DELETE FROM purchase_tally_response WHERE purchase_id = 105");
    const two = await a.tallyUsecase.create({
      MasterID: "TALLY-OWN-ID", VoucherNo: "951", InvoiceValue: 525, SupplierName: "x",
      CostCentre: "Daily Needs-Vallalar Salai", GSTIN: "34CCCCC0000C1Z5",
    });
    assert.equal(two.code, 409, "the old code linked the newest one silently");
    assert.equal((await q("SELECT COUNT(*) n FROM purchase_tally_response WHERE purchase_id IN (103,105)"))[0].n, 0);
    // restore 105 for the delete tests
    await q("INSERT INTO purchase_tally_response (MasterID, purchase_id, VoucherNo, InvoiceValue, SupplierName, CostCentre, GSTIN) VALUES ('105-purchase-entry',105,'951',525,'DN1 FY25','Daily Needs-Vallalar Salai','34CCCCC0000C1Z5')");
  });

  it("deleting by voucher number refuses when the number spans branches or years; by purchase id deletes exactly one", async () => {
    const before = await q("SELECT purchase_id FROM purchase_tally_response ORDER BY purchase_id");
    const old = await a.purchaseUsecase.deleteTallyResponse("951");
    assert.equal(old.code, 409);
    assert.deepEqual(await q("SELECT purchase_id FROM purchase_tally_response ORDER BY purchase_id"), before, "nothing deleted");

    const one = await a.purchaseUsecase.deleteTallyResponseForPurchase(104, ACCOUNTS);
    assert.equal(one.code, 200);
    const log = await audit(104);
    assert.deepEqual(log.map((l) => l.action), ["tally_response_deleted"]);
    assert.equal(JSON.parse(log[0].detail).MasterID, "104-purchase-entry", "what was removed is on record");
    assert.equal((await q("SELECT COUNT(*) n FROM purchase WHERE purchase_id = 104"))[0].n, 1, "the purchase itself is not deleted");
    const left = (await q("SELECT purchase_id FROM purchase_tally_response ORDER BY purchase_id")).map((r) => String(r.purchase_id));
    assert.deepEqual(left, before.map((r) => String(r.purchase_id)).filter((id) => id !== "104"));
    assert.equal((await a.purchaseUsecase.deleteTallyResponseForPurchase(104)).code, 404);

    const unique = await a.purchaseUsecase.deleteTallyResponse("6372");
    assert.equal(unique.code, 200, "a voucher number on one purchase only still deletes, as before");
    assert.equal((await q("SELECT COUNT(*) n FROM purchase_tally_response WHERE purchase_id = 101"))[0].n, 0);
  });

  // ------------------------------------ changed in RetailPilot after approval
  const change = async (id) => (await a.purchaseRepo.getById(id)).data.retailpilot_change;
  const listed = async () => (await a.purchaseRepo.getAll({ retailpilot_changed: true })).data.map((p) => p.mmh_mrc_no);

  it("a pushed bill corrected in RetailPilot is flagged with old and new values; the bill itself stays frozen", async () => {
    const LATE = rpRow({ invoice_slug: "INV-LATE", mrc_no: 6500, supplier_gstn: "34GGGGG0000G1Z5" });
    setRows(LATE);
    await run();
    const id = (await byslug("INV-LATE")).purchase_id;
    assert.equal((await approve(id)).code, 200);
    assert.equal((await a.tallyUsecase.create({
      MasterID: `${id}-purchase-entry`, VoucherNo: "6500", InvoiceValue: 1050.4, SupplierName: "A Supplier",
      CostCentre: "\tDaily Needs-Warehouse", GSTIN: "34GGGGG0000G1Z5",
    })).code, 200);
    let r = await run();
    assert.deepEqual(r.changed_after_approval, []);
    assert.equal((await change(id)), null);

    setRows({ ...LATE, taxable: "900", invoice_amount: "945.00" });
    const frozen = await byslug("INV-LATE");
    const dry = await run({ dryRun: true });
    assert.equal(dry.changed_after_approval.length, 1, "a dry run reports it");
    assert.equal((await q("SELECT COUNT(*) n FROM purchase_retailpilot_change"))[0].n, 0, "and writes nothing");
    r = await run();
    assert.deepEqual([r.approved_untouched, r.changed_after_approval.length], [1, 1]);
    assert.deepEqual((await change(id)).changes, [
      { field: "Bill amount", type: "amount", from: 1050.4, to: 945 },
      { field: "Taxable 5%", type: "amount", from: 1000, to: 900 },
      { field: "Total GST", type: "amount", from: 50, to: 45 },
    ]);
    assert.deepEqual(await byslug("INV-LATE"), frozen);
    assert.deepEqual(await listed(), ["INV-LATE"]);
    a.late = { id, LATE };
  });

  it("the flag stays over repeated syncs, and unlocking and approving again does not clear it: Tally is still wrong", async () => {
    const { id } = a.late;
    const rec = async () => (await q("SELECT * FROM purchase_retailpilot_change WHERE purchase_id = ?", [id]))[0];
    const before = await rec();
    await run();
    assert.deepEqual(await rec(), before);
    await unlock(id);
    const r = await run();
    assert.deepEqual([r.updated, r.changed_after_approval.length], [1, 1], "applied in DNDS, still reported for Tally");
    assert.equal((await approve(id)).code, 200);
    await run();
    assert.equal((await change(id)).changes.length, 3);
  });

  it("Corrected in Tally: refused for an outdated view, then recorded with who did it; only a later change reopens it", async () => {
    const { id, LATE } = a.late;
    const stale = (await change(id)).fingerprint;
    setRows({ ...LATE, taxable: "800", invoice_amount: "840.00" });
    await run();
    assert.equal((await a.purchaseUsecase.resolveRetailPilotChange(id, stale, ACCOUNTS)).code, 409);
    assert.equal((await a.purchaseUsecase.resolveRetailPilotChange(id, (await change(id)).fingerprint, ACCOUNTS)).code, 200);
    assert.equal(await change(id), null);
    const log = (await audit(id)).filter((l) => l.action === "retailpilot_change_resolved");
    assert.equal(log.length, 1);
    assert.equal(log[0].actor_employee_id, 501);
    assert.equal(JSON.parse(log[0].detail).changes[0].to, 840);

    let r = await run();
    assert.deepEqual(r.changed_after_approval, [], "stays done");
    setRows({ ...LATE, taxable: "700", invoice_amount: "735.00" });
    r = await run();
    assert.deepEqual(r.changed_after_approval[0].changes[0], { field: "Bill amount", type: "amount", from: 840, to: 735 });
    assert.equal((await a.purchaseUsecase.resolveRetailPilotChange(9999, stale, ACCOUNTS)).code, 404);
  });

  it("an approved bill not in Tally: flagged; unlocked, the sync applies the change and the flag goes", async () => {
    const NP = rpRow({ invoice_slug: "INV-NOTPUSHED", mrc_no: 6501 });
    setRows(NP);
    await run();
    const id = (await byslug("INV-NOTPUSHED")).purchase_id;
    await approve(id);
    setRows({ ...NP, taxable: "900", invoice_amount: "945.00" });
    await run();
    assert.equal((await change(id)).changes.length, 3);
    await unlock(id);
    assert.equal(await change(id), null, "not shown on an unlocked bill");
    const r = await run();
    assert.equal(r.updated, 1);
    assert.equal((await q("SELECT COUNT(*) n FROM purchase_retailpilot_change WHERE purchase_id = ?", [id]))[0].n, 0);
    await approve(id);
    assert.deepEqual((await run()).changed_after_approval, []);
  });

  it("every synced bill says when it was checked, and is compared as it stands now", async () => {
    const C = rpRow({ invoice_slug: "INV-CHECK", mrc_no: 6502 });
    setRows(C);
    await run({ dryRun: true });
    await run();
    const id = (await byslug("INV-CHECK")).purchase_id;
    const check = async () => (await a.purchaseRepo.getById(id)).data.retailpilot_check;
    assert.deepEqual((await check()).differences, []);
    assert.ok((await check()).checked_at);
    // Accounts correct it after the sync: no new sync needed to see it.
    await screenSave(id, { supplier_gstn: "34ZZZZZ0000Z1Z5" });
    assert.deepEqual((await check()).differences, [{ field: "Supplier GSTIN", type: "text", from: "34ZZZZZ0000Z1Z5", to: "34AAAAA0000A1Z5" }]);
    await q("UPDATE retailpilot_check SET checked_at = '2026-01-01' WHERE record_id = ?", [id]);
    await run();
    assert.ok(new Date((await check()).checked_at) > new Date("2026-06-01"), "an unchanged bill is checked again too");
    assert.equal((await a.purchaseRepo.getById(101)).data.retailpilot_check, null, "a GoFrugal bill never is");
    assert.ok((await a.purchaseRepo.getAll({})).data.find((p) => p.mmh_mrc_no === "INV-CHECK").retailpilot_check);
  });

  // -------------------------------------------------------------- rollback
  it("rolling the column migration back after RetailPilot bills exist is refused by MySQL, and loses nothing", async () => {
    const before = await q("SELECT purchase_id, mmh_mrc_no, mmh_mrc_refno FROM purchase ORDER BY purchase_id");
    await q(sqlFile("20270220120000-purchase-retailpilot-change-down.sql"));
    await q(sqlFile("20261206120000-purchase-audit-log-down.sql"));
    await q(sqlFile("20261205120000-purchase-retailpilot-source-down.sql"));
    await assert.rejects(q(sqlFile("20261204120000-purchase-retailpilot-columns-down.sql")), /Incorrect integer value|Truncated|Data truncated/);
    assert.deepEqual(await q("SELECT purchase_id, mmh_mrc_no, mmh_mrc_refno FROM purchase ORDER BY purchase_id"), before);
    const col = await q(`SELECT column_type t FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'purchase' AND column_name = 'mmh_mrc_no'`);
    assert.equal(col[0].t || col[0].COLUMN_TYPE, "varchar(50)");
  });
});
