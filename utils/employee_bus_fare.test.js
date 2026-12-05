/**
 *   node --test utils/employee_bus_fare.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { parseBusFarePerDay } = require("./employee_bus_fare");

describe("parseBusFarePerDay", () => {
  it("blank clears the rate", () => {
    for (const v of [null, undefined, "", "  "]) assert.deepEqual(parseBusFarePerDay(v), { ok: true, value: null });
  });
  it("accepts whole rupees, as a number or text", () => {
    assert.deepEqual(parseBusFarePerDay(15), { ok: true, value: 15 });
    assert.deepEqual(parseBusFarePerDay("20"), { ok: true, value: 20 });
    assert.deepEqual(parseBusFarePerDay(0), { ok: true, value: 0 });
  });
  it("refuses negative, fractional, too large and non-numbers", () => {
    for (const v of [-1, 12.5, 10000, "abc"]) assert.equal(parseBusFarePerDay(v).ok, false, String(v));
  });
});
