/**
 * Expiry log: date rules, barcode handling, save / duplicate rule, and the
 * routes' permission and outlet scoping.
 *
 *   node --test utils/expiry_log.test.js
 */
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const E = require("./expiry_log");
const buildUsecase = require("../usecase/expiry_log");
const buildRoutes = require("../routes/expiry_log");
const buildSync = require("../usecase/expiry_barcode_sync");

describe("resolveDates", () => {
  it("day: a real date is kept", () => {
    assert.deepEqual(E.resolveDates({ precision: "day", expiry: "2027-02-28" }), { expiry_date: "2027-02-28", mfg_date: null });
    assert.ok(E.resolveDates({ precision: "day", expiry: "2027-02-30" }).error);
    assert.ok(E.resolveDates({ precision: "day", expiry: "2027-02" }).error);
  });
  it("month only: the last day of the month, leap years included", () => {
    assert.equal(E.resolveDates({ precision: "month", expiry: "2028-02" }).expiry_date, "2028-02-29");
    assert.equal(E.resolveDates({ precision: "month", expiry: "2027-02" }).expiry_date, "2027-02-28");
    assert.equal(E.resolveDates({ precision: "month", expiry: "2027-12" }).expiry_date, "2027-12-31");
    assert.ok(E.resolveDates({ precision: "month", expiry: "2027-13" }).error);
  });
  it("no date: nothing stored", () => {
    assert.deepEqual(E.resolveDates({ precision: "none", expiry: "2027-01-01", mfg: "2026-01" }), { expiry_date: null, mfg_date: null });
  });
  it("MFG month only is the 1st; MFG after expiry is refused", () => {
    assert.equal(E.resolveDates({ precision: "month", expiry: "2027-06", mfg: "2026-06" }).mfg_date, "2026-06-01");
    assert.equal(E.resolveDates({ precision: "day", expiry: "2027-06-10", mfg: "2026-06-03" }).mfg_date, "2026-06-03");
    assert.ok(E.resolveDates({ precision: "day", expiry: "2027-06-10", mfg: "2027-07" }).error);
    assert.ok(E.resolveDates({ precision: "day", expiry: "2027-06-10", mfg: "June" }).error);
  });
});

describe("barcodes", () => {
  it("normalises and refuses junk", () => {
    assert.equal(E.normalizeBarcode(" 8901 063-010 31 "), "890106301031");
    assert.equal(E.normalizeBarcode("12"), "");
    assert.equal(E.normalizeBarcode("89'; DROP"), "");
  });
  it("UPC-A and EAN-13 with a leading 0 find each other", () => {
    assert.deepEqual(E.barcodeVariants("012345678905"), ["012345678905", "0012345678905"]);
    assert.deepEqual(E.barcodeVariants("0012345678905"), ["0012345678905", "012345678905"]);
    assert.deepEqual(E.barcodeVariants("8901063010314"), ["8901063010314"]);
  });
  it("the default source is article_eans, enabled codes only", () => {
    const q = E.buildBarcodeQuery({ table: "public.article_eans", articleColumn: "article_id", barcodeColumn: "ean", enabledColumn: "enabled" });
    assert.match(q, /SELECT b\.article_id AS article_id, b\.ean AS barcode/);
    assert.match(q, /FROM public\.article_eans b/);
    assert.match(q, /AND b\.enabled = true/);
    assert.equal(E.buildBarcodeQuery({ table: "t", articleColumn: "a", barcodeColumn: "b", enabledColumn: "x y" }), null);
  });
  it("the masterhub query takes only bare identifiers", () => {
    assert.match(E.buildBarcodeQuery({ table: "public.article_barcodes", articleColumn: "article_slug", barcodeColumn: "barcode" }), /FROM public\.article_barcodes b/);
    assert.equal(E.buildBarcodeQuery({ table: "x; drop", articleColumn: "a", barcodeColumn: "b" }), null);
    assert.equal(E.buildBarcodeQuery({ table: "t", articleColumn: "", barcodeColumn: "b" }), null);
  });
  it("rows are de-duplicated and bad ones dropped", () => {
    assert.deepEqual(
      E.barcodeRows([
        { article_id: "100001", barcode: "8901063010314" },
        { article_id: 100001, barcode: "8901063010314" },
        { article_id: "abc", barcode: "8901063010314" },
        { article_id: 100002, barcode: null },
        { article_id: 100002, barcode: "8901063010321" },
      ]),
      [
        { barcode: "8901063010314", product_id: 100001 },
        { barcode: "8901063010321", product_id: 100002 },
      ]
    );
  });
});

describe("barcode sync", () => {
  const source = { table: "public.t", articleColumn: "a", barcodeColumn: "b" };
  it("keeps the old copy when RetailPilot returns nothing", async () => {
    let wrote = false;
    const repo = { upsertBarcodes: async () => (wrote = true), deleteBarcodesBefore: async () => 0, knownProductIds: async (ids) => new Set(ids) };
    const r = await buildSync({ isConfigured: () => true, queryAll: async () => [] }, repo, source).run();
    assert.equal(r.code, 400);
    assert.equal(wrote, false);
  });
  it("an article with several barcodes keeps them all; then removes what RetailPilot no longer has", async () => {
    const calls = [];
    const repo = {
      knownProductIds: async (ids) => new Set(ids),
      upsertBarcodes: async (rows) => calls.push(["up", rows.length]),
      deleteBarcodesBefore: async () => (calls.push(["del"]), 3),
    };
    const mh = {
      isConfigured: () => true,
      queryAll: async () => [
        { article_id: 100001, barcode: "8901063010314" },
        { article_id: 100001, barcode: "E26354001" },
        { article_id: 100001, barcode: "100001" },
      ],
    };
    const r = await buildSync(mh, repo, source).run();
    assert.equal(r.code, 200);
    assert.equal(r.barcodes, 3);
    assert.equal(r.row_count, 3);
    assert.equal(r.articles, 1);
    assert.equal(r.removed, 3);
    assert.deepEqual(calls, [["up", 3], ["del"]]);
  });
  it("writes nothing when the article ids are not item codes", async () => {
    let wrote = false;
    const repo = { knownProductIds: async () => new Set([1]), upsertBarcodes: async () => (wrote = true), deleteBarcodesBefore: async () => 0 };
    const rows = [1, 2, 3, 4].map((id) => ({ article_id: id, barcode: `890106301031${id}` }));
    const r = await buildSync({ isConfigured: () => true, queryAll: async () => rows }, repo, source).run();
    assert.equal(r.code, 422);
    assert.equal(r.articles_in_master, 1);
    assert.equal(wrote, false);
  });
  it("reads from the first RetailPilot product whose key may read the table", async () => {
    const refuse = { isConfigured: () => true, queryAll: async () => { throw Object.assign(new Error("400"), { spectraError: "whitelist_violation" }); } };
    const ok = { isConfigured: () => true, queryAll: async () => [{ article_id: 100001, barcode: "8901063010314" }] };
    const repo = { knownProductIds: async (ids) => new Set(ids), upsertBarcodes: async () => {}, deleteBarcodesBefore: async () => 0 };
    const r = await buildSync([{ name: "runway", client: refuse }, { name: "masterhub", client: ok }], repo, source).run();
    assert.equal(r.code, 200);
    assert.equal(r.read_from, "masterhub");
    const none = await buildSync([{ name: "runway", client: refuse }, { name: "masterhub", client: refuse }], repo, source).run();
    assert.equal(none.code, 400);
    assert.match(none.msg, /refused by runway and masterhub/);
  });
  it("is not configured without a source", async () => {
    const r = await buildSync({ isConfigured: () => true }, {}, {}).run();
    assert.equal(r.code, 400);
  });
});

/** In-memory stand-in for repository/expiry_log.js. */
function fakeRepo() {
  const rows = [];
  const items = { 100001: { product_id: 100001, de_name: "AASHIRVAAD ATTA 5KG", de_display_name: "Aashirvaad Atta 5kg" } };
  return {
    rows,
    getOutlet: async (id) => (id === 3 || id === 4 ? { outlet_id: id, outlet_code: `DN${id}` } : null),
    getItem: async (id) => items[id] || null,
    findItemsByBarcode: async (codes) => (codes.includes("8901063010314") ? [items[100001]] : []),
    searchItems: async () => [items[100001]],
    latestMrp: async () => new Map([[100001, 299]]),
    findOpenDuplicate: async (r) =>
      rows.find(
        (x) =>
          x.status === "open" &&
          x.outlet_id === r.outlet_id &&
          (r.item_code != null ? x.item_code === r.item_code : x.item_code == null && x.item_name.toLowerCase() === r.item_name.toLowerCase()) &&
          x.expiry_date === r.expiry_date &&
          (!r.batch_no || x.batch_no === r.batch_no)
      ) || null,
    insert: async (r) => {
      rows.push({ ...r, id: rows.length + 1, status: "open" });
      return rows.length;
    },
    getById: async (id) => rows.find((x) => x.id === id) || null,
    update: async (id, f, by) => {
      const x = rows.find((r) => r.id === id);
      Object.entries(f).forEach(([k, v]) => {
        if (k === "addQty") x.qty += v;
        else if (v !== undefined) x[k] = v;
      });
      x.updated_by = by;
      return 1;
    },
    list: async (f) => rows.filter((r) => !f.outletIds || f.outletIds.includes(r.outlet_id)),
    listSuppliers: async () => [],
  };
}

describe("save and the duplicate rule", () => {
  const base = { capture_mode: "barcode", scanned_barcode: "8901063010314", item_code: 100001, precision: "month", expiry: "2027-03", qty: 4 };
  it("stores the master name, month-end expiry, and who saved it", async () => {
    const repo = fakeRepo();
    const r = await buildUsecase(repo).save(base, 3, 77);
    assert.equal(r.entry.item_name, "Aashirvaad Atta 5kg");
    assert.equal(r.entry.expiry_date, "2027-03-31");
    assert.equal(r.entry.match_source, "barcode");
    assert.equal(r.entry.outlet_code, "DN3");
    assert.equal(r.entry.created_by, 77);
  });
  it("a second open entry for the same outlet + item + expiry is not inserted; staff choose add or replace", async () => {
    const repo = fakeRepo();
    const U = buildUsecase(repo);
    await U.save(base, 3, 77);
    const again = await U.save({ ...base, qty: 2 }, 3, 78);
    assert.ok(again.duplicate);
    assert.equal(repo.rows.length, 1);
    const added = await U.save({ ...base, qty: 2, on_duplicate: "add", duplicate_id: again.duplicate.id }, 3, 78);
    assert.equal(added.entry.qty, 6);
    assert.equal(added.entry.updated_by, 78);
    const replaced = await U.save({ ...base, qty: 1, on_duplicate: "replace", duplicate_id: again.duplicate.id }, 3, 78);
    assert.equal(replaced.entry.qty, 1);
    assert.equal(repo.rows.length, 1);
  });
  it("another outlet, another expiry or another batch is a new entry", async () => {
    const repo = fakeRepo();
    const U = buildUsecase(repo);
    await U.save({ ...base, batch_no: "B1" }, 3, 77);
    assert.ok((await U.save(base, 4, 77)).entry);
    assert.ok((await U.save({ ...base, expiry: "2027-04" }, 3, 77)).entry);
    assert.ok((await U.save({ ...base, batch_no: "B2" }, 3, 77)).entry);
    assert.equal(repo.rows.length, 4);
  });
  it("not in master saves the typed name, flagged", async () => {
    const repo = fakeRepo();
    const r = await buildUsecase(repo).save({ capture_mode: "manual", item_name: "Local pickle 250g", precision: "none", qty: 3 }, 3, 77);
    assert.equal(r.entry.item_code, null);
    assert.equal(r.entry.match_source, "not_in_master");
    assert.equal(r.entry.expiry_date, null);
  });
  it("refuses a bad date or an unknown item", async () => {
    const U = buildUsecase(fakeRepo());
    await assert.rejects(U.save({ ...base, precision: "day", expiry: "2027-02-30" }, 3, 77), { status: 400 });
    await assert.rejects(U.save({ ...base, item_code: 5 }, 3, 77), { status: 400 });
  });
  it("lookup: unknown barcode is 404; MRP comes with the item", async () => {
    const U = buildUsecase(fakeRepo());
    await assert.rejects(U.lookup("1234567890128", 3), { status: 404 });
    const r = await U.lookup("8901063010314", 3);
    assert.equal(r.items[0].mrp, 299);
  });
});

describe("routes: permissions and outlet scoping", () => {
  let server;
  let base;
  const repo = fakeRepo();
  // token roles: header x-role = staff | buyer | admin; x-store = store_id
  const grants = {
    staff: ["view_expiry_log", "add_expiry_log"],
    viewer: ["view_expiry_log"],
    buyer: ["view_expiry_log", "add_expiry_log", "manage_expiry_log"],
    admin: ["view_expiry_log", "add_expiry_log", "manage_expiry_log", "all_stores"],
    manager: ["view_expiry_log", "add_expiry_log", "all_stores"],
  };
  const permissions = {
    ADMIN_USER_TYPE: 2,
    has: async (req, ...keys) => keys.every((k) => grants[req.decoded.role].includes(k)),
    require: (key) => (req, res, next) =>
      grants[req.decoded.role].includes(key) ? next() : res.status(403).json({ code: 403 }),
  };
  before(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.decoded = { role: req.headers["x-role"], user_type: req.headers["x-role"] === "admin" ? 2 : 1, store_id: Number(req.headers["x-store"]), employee_id: 50 };
      next();
    });
    const sync = { run: async () => ({ code: 200, barcodes: 0 }) };
    app.use("/expiry-log", buildRoutes({ usecase: buildUsecase(repo), permissions, barcodeSync: sync, nearExpiryDays: 45 }).getRouter());
    await new Promise((r) => {
      server = app.listen(0, r);
    });
    base = `http://127.0.0.1:${server.address().port}/expiry-log`;
  });
  after(() => server.close());

  const call = (method, path, role, store, body) =>
    fetch(base + path, {
      method,
      headers: { "content-type": "application/json", "x-role": role, "x-store": String(store) },
      body: body ? JSON.stringify(body) : undefined,
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const entry = { capture_mode: "manual", item_code: 100001, precision: "day", expiry: "2027-01-15", qty: 2 };

  it("staff log for their own outlet; naming another is refused", async () => {
    const ok = await call("POST", "/", "staff", 3, entry);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.entry.outlet_id, 3);
    const other = await call("POST", "/", "staff", 3, { ...entry, outlet_id: 4 });
    assert.equal(other.status, 403);
  });
  it("only administrators log for another outlet; all_stores staff stay on their own", async () => {
    const r = await call("POST", "/", "admin", 3, { ...entry, outlet_id: 4 });
    assert.equal(r.body.data.entry.outlet_id, 4);
    assert.equal((await call("POST", "/", "manager", 3, { ...entry, expiry: "2027-02-10", outlet_id: 4 })).status, 403);
    const own = await call("POST", "/", "manager", 3, { ...entry, expiry: "2027-02-10" });
    assert.equal(own.body.data.entry.outlet_id, 3);
    assert.equal((await call("GET", "/config", "manager", 3)).body.data.choose_outlet, false);
    assert.equal((await call("GET", "/config", "admin", 3)).body.data.choose_outlet, true);
  });
  it("view only cannot save; validation errors are 400", async () => {
    assert.equal((await call("POST", "/", "viewer", 3, entry)).status, 403);
    assert.equal((await call("POST", "/", "staff", 3, { ...entry, qty: 0 })).status, 400);
    assert.equal((await call("POST", "/", "staff", 3, { ...entry, precision: "week" })).status, 400);
  });
  it("the list is the caller's outlet unless all_stores", async () => {
    const staff = await call("GET", "/", "staff", 3);
    assert.ok(staff.body.data.every((r) => r.outlet_id === 3));
    assert.equal((await call("GET", "/?outlet_id=4", "staff", 3)).status, 403);
    const admin = await call("GET", "/", "admin", 3);
    assert.ok(admin.body.data.some((r) => r.outlet_id === 4));
  });
  it("staff change only their outlet's entries; buyers change any", async () => {
    const at4 = repo.rows.find((r) => r.outlet_id === 4);
    assert.equal((await call("PATCH", `/${at4.id}`, "staff", 3, { status: "sold" })).status, 403);
    const b = await call("PATCH", `/${at4.id}`, "buyer", 3, { status: "markdown", qty: 1 });
    assert.equal(b.status, 200);
    assert.equal(b.body.data.status, "markdown");
    assert.equal((await call("PATCH", `/${at4.id}`, "buyer", 3, { status: "gone" })).status, 400);
  });
  it("the barcode sync is for manage_expiry_log only", async () => {
    assert.equal((await call("POST", "/barcode-sync", "staff", 3)).status, 403);
    assert.equal((await call("POST", "/barcode-sync", "buyer", 3)).status, 200);
  });
});

describe("match source", () => {
  it("a search pick after an unknown barcode is staff_pick, not barcode", async () => {
    const r = await buildUsecase(fakeRepo()).save(
      { capture_mode: "barcode", scanned_barcode: "1234567890128", item_code: 100001, precision: "none", qty: 1 },
      3,
      77
    );
    assert.equal(r.entry.match_source, "staff_pick");
    assert.equal(r.entry.scanned_barcode, "1234567890128");
  });
});

describe("RetailPilot item facts: purchase return and shelf life", () => {
  const buildFactsSync = require("../usecase/expiry_item_facts_sync");
  const R = (id, attr, v) => ({ article_id: id, store_id: "s", attr_id: attr, attr_value: v });
  const RET = "purchase_return_allowed";
  const LIFE = "total_shelf_life_in_days";
  it("one row per item with both values; disagreeing stores mean no return and the shorter life", () => {
    const r = E.itemFactRows([
      R("10", RET, "true"), R("10", RET, "false"), R("10", LIFE, "365"),
      R("11", RET, "TRUE"), R("11", LIFE, "180"), R("11", LIFE, "90"),
      R("12", LIFE, "45"),
      R("13", RET, "maybe"), R("13", LIFE, "-4"),
      R("x", RET, "true"),
    ]);
    assert.deepEqual(r.rows, [
      { product_id: 10, return_allowed: false, shelf_life_days: 365 },
      { product_id: 11, return_allowed: true, shelf_life_days: 90 },
      { product_id: 12, return_allowed: null, shelf_life_days: 45 },
    ]);
    assert.equal(r.mixed, 2);
    assert.equal(r.skipped, 3);
  });
  it("reads the two attributes only", () => {
    assert.match(E.ITEM_FACTS_QUERY, /FROM derived\.article_store_attributes a\s+WHERE a\.attr_id IN \('purchase_return_allowed', 'total_shelf_life_in_days'\)/);
  });
  const client = (rows, err) => ({
    isConfigured: () => true,
    queryAll: async () => {
      if (err) throw err;
      return rows;
    },
  });
  const repo = (known) => {
    const r = { written: null, knownProductIds: async (ids) => new Set(ids.filter((i) => known.includes(i))) };
    r.upsertItemFacts = async (rows) => (r.written = rows);
    r.deleteItemFactsBefore = async () => 3;
    return r;
  };
  it("writes the items in the master with their counts", async () => {
    const rp = repo([10, 11]);
    const out = await buildFactsSync(client([R(10, RET, "false"), R(10, LIFE, "365"), R(11, RET, "true"), R(99, RET, "true")]), rp).run();
    assert.equal(out.code, 200);
    assert.equal(out.no_return, 1);
    assert.equal(out.with_shelf_life, 1);
    assert.equal(out.removed, 3);
    assert.deepEqual(rp.written.map((w) => w.product_id), [10, 11]);
  });
  it("keeps the old copy on an empty answer, a refusal, or ids that are not item codes", async () => {
    assert.equal((await buildFactsSync(client([]), repo([])).run()).code, 400);
    const refused = Object.assign(new Error("no"), { spectraError: "whitelist_violation" });
    assert.equal((await buildFactsSync(client(null, refused), repo([])).run()).code, 400);
    const rp = repo([]);
    assert.equal((await buildFactsSync(client([R(5, RET, "true")]), rp).run()).code, 422);
    assert.equal(rp.written, null);
  });
});
