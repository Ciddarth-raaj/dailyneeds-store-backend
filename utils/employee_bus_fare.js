/**
 * BUS FARE PER PRESENT DAY - `new_employee.bus_fare_per_day`.
 *
 * For Contract employees: rupees paid to their contractor for each Present
 * Day, beside the contractor commission, on the Cash Payment Excel's Contract
 * Employees sheet. Not salary: it never enters gross, net pay, PF or ESI.
 */

/** DECIMAL(8,2) holds up to 999999.99; a daily fare is far below this. */
const MAX_BUS_FARE_PER_DAY = 9999;

/**
 * The stored value for what a human typed, or a reason it cannot be stored.
 * Blank, null and undefined clear it (no bus fare); otherwise a non-negative
 * whole number of rupees.
 */
function parseBusFarePerDay(input) {
  if (input === null || input === undefined || String(input).trim() === "") {
    return { ok: true, value: null };
  }
  const n = Number(input);
  if (!Number.isFinite(n)) return { ok: false, reason: "bus_fare_per_day must be an amount in rupees" };
  if (n < 0) return { ok: false, reason: "bus_fare_per_day cannot be negative" };
  if (n > MAX_BUS_FARE_PER_DAY) return { ok: false, reason: `bus_fare_per_day cannot be more than ${MAX_BUS_FARE_PER_DAY}` };
  // Paid in cash to the contractor, so whole rupees only.
  if (!Number.isInteger(n)) return { ok: false, reason: "bus_fare_per_day must be in whole rupees" };
  return { ok: true, value: n };
}

module.exports = { parseBusFarePerDay, MAX_BUS_FARE_PER_DAY };
