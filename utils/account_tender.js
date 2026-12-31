/**
 * Account Sheet - Tender Mix (card_amount / edc_amount / upi_amount).
 *
 * The till slip splits the non-cash tenders into Card, EDC and UPI. The
 * sheet stores each one, and keeps card_sales as their sum so the Total
 * Difference, the Tally export and every report read it as before:
 *
 *   Card Sales = Card + EDC + UPI
 */
const { toPaise } = require("./account_difference");
const { walletAmountOrNull } = require("./account_wallet");

const TENDER_FIELDS = ["card_amount", "edc_amount", "upi_amount"];

/**
 * The tender fields of a request body, normalised (non-negative, at most two
 * decimals; "" is 0), plus card_sales.
 *
 * When none of the three is sent (an older client), they stay null - kept as
 * they are on an update - and card_sales is used as sent. When any is sent,
 * a missing one counts as 0 and card_sales is set to their sum.
 * Throws a ValidationError when there is neither.
 */
function tenderValues(body) {
  const out = {};
  for (const field of TENDER_FIELDS) {
    out[field] = walletAmountOrNull(body ? body[field] : undefined, field);
  }

  if (TENDER_FIELDS.every((field) => out[field] === null)) {
    const cardSales = body ? body.card_sales : undefined;
    if (cardSales === undefined || cardSales === null || cardSales === "") {
      const err = new Error('"card_amount", "edc_amount" and "upi_amount" are required');
      err.name = "ValidationError";
      throw err;
    }
    out.card_sales = cardSales;
    return out;
  }

  let sum = 0;
  for (const field of TENDER_FIELDS) {
    if (out[field] === null) out[field] = 0;
    sum += toPaise(out[field]);
  }
  out.card_sales = sum / 100;
  return out;
}

module.exports = { TENDER_FIELDS, tenderValues };
