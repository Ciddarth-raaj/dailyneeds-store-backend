/**
 * Shelf life capture: days conversion, one value per item, replace, and
 * the routes' permissions.
 *
 *   node --test usecase/shelf_life.test.js
 */
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const buildUsecase = require("./shelf_life");
const buildRoutes = require("../routes/shelf_life");
const { shelfLifeDays, shelfLifeFromDates } = buildUsecase;

function fakeRepo() {
  const rows = [];
  return {
    rows,
    findExisting: async (r) =>
      rows.find((x) => (r.item_code != null ? x.item_code === r.item_code : x.item_code == null && x.item_name.toLowerCase() === r.item_name.toLowerCase())) || null,
    insert: async (r) => {
      rows.push({ ...r, id: rows.length + 1 });
      return rows.length;
    },
    getById: async (id) => rows.find((x) => x.id === id) || null,
    update: async (id, f, by) => {
      const x = rows.find((r) => r.id === id);
      ["source", "shelf_life_value", "shelf_life_unit", "shelf_life_days", "date_precision", "mfg_date", "expiry_date"].forEach((k) => (x[k] = f[k]));
      x.updated_by = by;
      return 1;
    },
    list: async () => rows,
    listSuppliers: async () => [],
  };
}
const items = {
  repo: { getItem: async (id) => (id === 100001 ? { product_id: 100001, de_name: "AASHIRVAAD ATTA 5KG" } : null) },
  lookup: async () => ({ items: [] }),
  search: async () => [],
};

describe("shelf life", () => {
  it("converts to days: months 30, years 365", () => {
    assert.equal(shelfLifeDays(9, "months"), 270);
    assert.equal(shelfLifeDays(2, "years"), 730);
    assert.equal(shelfLifeDays(45, "days"), 45);
    assert.equal(shelfLifeDays(0, "days"), null);
    assert.equal(shelfLifeDays(1.5, "months"), null);
    assert.equal(shelfLifeDays(3, "weeks"), null);
  });

  it("from MFG and expiry dates: days between full dates, months between month-only dates", () => {
    assert.deepEqual(shelfLifeFromDates({ precision: "day", mfg: "2026-10-01", expiry: "2027-03-30" }), {
      value: 180, unit: "days", days: 180, mfg_date: "2026-10-01", expiry_date: "2027-03-30",
    });
    assert.deepEqual(shelfLifeFromDates({ precision: "month", mfg: "2026-10", expiry: "2027-07" }), {
      value: 9, unit: "months", days: 270, mfg_date: "2026-10-01", expiry_date: "2027-07-31",
    });
    assert.ok(shelfLifeFromDates({ precision: "month", mfg: "2026-10", expiry: "2026-10" }).error);
    assert.ok(shelfLifeFromDates({ precision: "day", mfg: "2027-01-01", expiry: "2026-12-01" }).error);
    assert.ok(shelfLifeFromDates({ precision: "day", mfg: "2026-10", expiry: "2027-03-30" }).error);
    assert.ok(shelfLifeFromDates({ precision: "day", mfg: "2026-02-30", expiry: "2027-03-30" }).error);
  });

  it("saves the dates source with both dates kept", async () => {
    const repo = fakeRepo();
    const r = await buildUsecase(repo, items).save(
      { item_code: 100001, capture_mode: "barcode", source: "dates", precision: "month", mfg: "2026-10", expiry: "2027-04" },
      3,
      55
    );
    assert.equal(r.entry.source, "dates");
    assert.equal(r.entry.shelf_life_value, 6);
    assert.equal(r.entry.shelf_life_unit, "months");
    assert.equal(r.entry.expiry_date, "2027-04-30");
  });

  it("one value per item: a second capture asks, replace updates the same row", async () => {
    const repo = fakeRepo();
    const U = buildUsecase(repo, items);
    const a = await U.save({ item_code: 100001, capture_mode: "barcode", scanned_barcode: "8901063010314", value: 6, unit: "months" }, 3, 55);
    assert.equal(a.entry.item_name, "AASHIRVAAD ATTA 5KG");
    assert.equal(a.entry.shelf_life_days, 180);
    const b = await U.save({ item_code: 100001, capture_mode: "barcode", value: 9, unit: "months" }, 4, 56);
    assert.equal(b.existing.id, a.entry.id);
    const c = await U.save({ item_code: 100001, capture_mode: "barcode", value: 9, unit: "months", on_existing: "replace", existing_id: a.entry.id }, 4, 56);
    assert.equal(c.replaced, true);
    assert.equal(c.entry.shelf_life_days, 270);
    assert.equal(c.entry.updated_by, 56);
    assert.equal(repo.rows.length, 1);
  });

  it("not in master saves the typed name; same name again asks", async () => {
    const repo = fakeRepo();
    const U = buildUsecase(repo, items);
    const a = await U.save({ item_name: "Local Pickle", capture_mode: "manual", value: 1, unit: "years" }, 3, 55);
    assert.equal(a.entry.item_code, null);
    assert.ok((await U.save({ item_name: "local pickle", capture_mode: "manual", value: 6, unit: "months" }, 3, 55)).existing);
  });

  it("refuses an unknown item or a bad value", async () => {
    const U = buildUsecase(fakeRepo(), items);
    await assert.rejects(U.save({ item_code: 5, capture_mode: "manual", value: 6, unit: "months" }, 3, 55), { status: 400 });
    await assert.rejects(U.save({ item_name: "X", capture_mode: "manual", value: 0, unit: "months" }, 3, 55), { status: 400 });
  });
});

describe("shelf life routes", () => {
  let server;
  let base;
  const grants = { viewer: ["view_shelf_life"], staff: ["view_shelf_life", "add_shelf_life"], capturer: ["add_shelf_life"] };
  const permissions = {
    has: async (req, ...keys) => keys.some((k) => (grants[req.decoded.role] || []).includes(k)),
    // Like middlewares/permissions.js: any one of the keys.
    require: (...keys) => (req, res, next) =>
      keys.some((k) => (grants[req.decoded.role] || []).includes(k)) ? next() : res.status(403).json({ code: 403 }),
  };
  before(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.decoded = { role: req.headers["x-role"], store_id: 3, employee_id: 55 };
      next();
    });
    app.use("/shelf-life", buildRoutes({ usecase: buildUsecase(fakeRepo(), items), permissions }).getRouter());
    await new Promise((r) => {
      server = app.listen(0, r);
    });
    base = `http://127.0.0.1:${server.address().port}/shelf-life`;
  });
  after(() => server.close());
  const call = (method, path, role, body) =>
    fetch(base + path, { method, headers: { "content-type": "application/json", "x-role": role }, body: body ? JSON.stringify(body) : undefined }).then(
      async (r) => ({ status: r.status, body: await r.json() })
    );

  it("view only cannot save; capture can; bad unit is 400", async () => {
    const body = { item_code: 100001, capture_mode: "barcode", value: 6, unit: "months" };
    assert.equal((await call("POST", "/", "viewer", body)).status, 403);
    const ok = await call("POST", "/", "staff", body);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.entry.outlet_id, 3);
    assert.equal((await call("POST", "/", "staff", { ...body, unit: "weeks" })).status, 400);
    assert.equal((await call("POST", "/", "staff", { ...body, source: "dates", precision: "day" })).status, 400);
    assert.equal((await call("GET", "/", "viewer")).body.data.length, 1);
    assert.equal((await call("PATCH", "/1", "viewer", { value: 3, unit: "months" })).status, 403);
    assert.equal((await call("PATCH", "/1", "staff", { value: 3, unit: "months" })).body.data.shelf_life_days, 90);
  });

  it("capture-only role can load /config (and capture), but not the list", async () => {
    const c = await call("GET", "/config", "capturer");
    assert.equal(c.status, 200);
    assert.equal(c.body.data.can_add, true);
    assert.equal((await call("GET", "/", "capturer")).status, 403);
  });

  it("read-photo: capture permission only; off (503) without a key; photo_enabled in config", async () => {
    assert.equal((await call("GET", "/config", "viewer")).body.data.photo_enabled, false);
    assert.equal((await call("POST", "/read-photo", "viewer", { image: "QUJD" })).status, 403);
    assert.equal((await call("POST", "/read-photo", "staff", { image: "not base64!" })).status, 400);
    assert.equal((await call("POST", "/read-photo", "staff", { image: "QUJD", media_type: "image/gif" })).status, 400);
    assert.equal((await call("POST", "/read-photo", "staff", { image: "QUJD" })).status, 503);
  });
});
