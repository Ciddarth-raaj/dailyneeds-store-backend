/**
 * Account Sheet - Tender Mix.
 *
 *   node --test utils/account_tender.test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { tenderValues } = require("./account_tender");
const { getAccountDifference } = require("./account_difference");

test("card_sales is Card + EDC + UPI", () => {
  const out = tenderValues({ card_amount: 448, edc_amount: "44145", upi_amount: 55190 });
  assert.deepEqual(out, {
    card_amount: 448,
    edc_amount: 44145,
    upi_amount: 55190,
    card_sales: 99783,
  });
});

test("a sent card_sales is overridden by the split", () => {
  const out = tenderValues({ card_sales: 1, card_amount: 0.1, edc_amount: 0.2 });
  assert.equal(out.card_sales, 0.3);
  assert.equal(out.upi_amount, 0);
});

test("older clients: card_sales used as sent, split left null", () => {
  const out = tenderValues({ card_sales: 500 });
  assert.deepEqual(out, {
    card_amount: null,
    edc_amount: null,
    upi_amount: null,
    card_sales: 500,
  });
});

test("neither split nor card_sales is a ValidationError", () => {
  assert.throws(() => tenderValues({}), { name: "ValidationError" });
  assert.throws(() => tenderValues({ edc_amount: -1 }), { name: "ValidationError" });
});

test("slip of 16-12-2026 reconciles to -41 (excess)", () => {
  const sheet = {
    total_sales: 163655,
    cash_handover_500: 119,
    cash_handover_200: 4,
    cash_handover_100: 1,
    loyalty: 1214,
    sales_return: 2299,
    ...tenderValues({ card_amount: 448, edc_amount: 44145, upi_amount: 55190 }),
  };
  assert.equal(getAccountDifference(sheet), -41);
});
