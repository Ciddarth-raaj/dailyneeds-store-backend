/**
 * Bus Fare per Present Day on the Employee Master - the edit path.
 *
 *   node --test usecase/employee_bus_fare_master.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const build = require("./employee_master");
const { EDITABLE_FIELDS } = require("../repository/employee_master");
const { EMPLOYEE_MASTER_COLUMNS } = require("../repository/employee");

function fakeRepo(store) {
  return {
    withTransaction: async (fn) => fn({ query: async () => [] }),
    lockEmployee: async (tx, id) => store.get(id) || null,
    updateEmployee: async (tx, id, patch) => {
      Object.assign(store.get(id), patch);
      return 1;
    },
    bumpTokenValidFrom: async () => {},
  };
}

const setup = () => {
  const store = new Map([[901, { employee_id: 901, employment_type: "Contract", bus_fare_per_day: null }]]);
  const uc = build(fakeRepo(store), { reconcileEmployee: async () => ({ action: "open_initial" }) }, {
    getLatestPeriod: async () => [],
    recordEvent: async () => {},
    insertEvent: async () => {},
  }, null);
  uc.today = () => "2026-01-10";
  return { store, uc };
};

describe("bus_fare_per_day", () => {
  it("is an editable Employee Master field the profile reads", () => {
    assert.ok(EDITABLE_FIELDS.includes("bus_fare_per_day"));
    assert.ok(EMPLOYEE_MASTER_COLUMNS.includes("new_employee.bus_fare_per_day"));
  });

  it("saves whole rupees, as a number or as text, and clears on a blank", async () => {
    const { store, uc } = setup();
    await uc.editEmployee(901, { bus_fare_per_day: "15" });
    assert.equal(store.get(901).bus_fare_per_day, 15);
    await uc.editEmployee(901, { bus_fare_per_day: "" });
    assert.equal(store.get(901).bus_fare_per_day, null);
  });

  it("refuses a negative or fractional rate, writing nothing", async () => {
    const { store, uc } = setup();
    for (const v of [-5, 12.5, "abc"]) {
      await assert.rejects(() => uc.editEmployee(901, { bus_fare_per_day: v }));
      assert.equal(store.get(901).bus_fare_per_day, null);
    }
  });

  it("the migration only adds a nullable column, and the down drops it", () => {
    const dir = path.join(__dirname, "../migrations/mysql/migrations");
    const up = fs.readFileSync(path.join(dir, "sqls/20270205120000-employee-bus-fare-per-day-up.sql"), "utf8").replace(/--[^\n]*/g, "");
    const down = fs.readFileSync(path.join(dir, "sqls/20270205120000-employee-bus-fare-per-day-down.sql"), "utf8").replace(/--[^\n]*/g, "");
    assert.match(up, /ALTER TABLE `new_employee`\s+ADD COLUMN `bus_fare_per_day` DECIMAL\(8,2\) NULL DEFAULT NULL/);
    assert.ok(!/UPDATE|INSERT/i.test(up), "no backfill");
    assert.match(down, /DROP COLUMN `bus_fare_per_day`/);
    assert.ok(fs.existsSync(path.join(dir, "20270205120000-employee-bus-fare-per-day.js")));
  });
});
