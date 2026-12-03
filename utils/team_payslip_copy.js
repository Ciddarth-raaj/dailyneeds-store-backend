/**
 * THE REPORTING MANAGER'S COPY OF A PAYSLIP - built on the server from the
 * frozen snapshot, so the fields it leaves out never reach the browser.
 *
 * AN ALLOW-LIST, NOT A DENY-LIST. Every field is copied by name; anything the
 * snapshot gains in a later schema version is left out until somebody adds it
 * here on purpose.
 *
 * LEFT OUT, by the agreed rule:
 *   - bank name, pay type, bank account, PAN
 *   - UAN, PF number, ESI number, PF / ESI wage, establishment codes
 *     (the whole `statutory` block, and the company's codes)
 *   - the advance block and the informational advance balance
 *   - the employer contribution / CTC block
 *   - the F&F declaration text (it is the employee's own receipt)
 *   - the source / calculation ids and OT audit items
 * Aadhaar is never in a payslip snapshot at all.
 *
 * KEPT: who and which month, the attendance basis, every earnings and
 * deduction line with its total, and the net pay. PF / ESI appear only as the
 * deduction AMOUNTS among the deduction lines.
 *
 * PURE. No database, no clock, no logging.
 */

const pick = (src, keys) => {
  const out = {};
  if (!src || typeof src !== "object") return out;
  keys.forEach((k) => {
    if (src[k] !== undefined) out[k] = src[k];
  });
  return out;
};

const lines = (block) =>
  (block && Array.isArray(block.lines) ? block.lines : []).map((l) => pick(l, ["key", "label", "amount", "optional"]));

const EMPLOYEE_KEYS = [
  "employee_id",
  "employee_name",
  "designation_name",
  "department_name",
  "store_name",
  "date_of_joining",
];

const ATTENDANCE_KEYS = [
  "monthly_gross",
  "salary_days",
  "daily_rate",
  "nrm_hours",
  "missing_hours",
  "missing_hours_deduction",
  "extra_days",
  "extra_day_amount",
  "approved_ot_hours",
  "ot_hourly_rate",
  "ot_amount",
  "prior_month_ot_amount",
];

const FNF_KEYS = [
  "last_working_day",
  "date_of_joining",
  "lop_days",
  "actual_working_days",
  "lateness_amount",
  "net_payable_label",
  "net_payable_words",
  "recoverable",
];

/** Every key that may ever appear in a manager's copy, top level. */
const TOP_LEVEL_KEYS = Object.freeze([
  "document_type",
  "company",
  "period",
  "employee",
  "attendance",
  "earnings",
  "deductions",
  "final",
  "fnf",
]);

function managerCopy(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const isFnf = snapshot.document_type === "FNF";
  const copy = {
    document_type: isFnf ? "FNF" : "PAYSLIP",
    company: pick(snapshot.company, ["name"]),
    period: pick(snapshot.period, ["year", "month", "label"]),
    employee: pick(snapshot.employee, EMPLOYEE_KEYS),
    attendance: pick(snapshot.attendance, ATTENDANCE_KEYS),
    earnings: { lines: lines(snapshot.earnings), total: snapshot.earnings ? snapshot.earnings.total : null },
    deductions: { lines: lines(snapshot.deductions), total: snapshot.deductions ? snapshot.deductions.total : null },
    final: pick(snapshot.final, ["net_pay_before_rounding", "net_pay_rounding", "net_pay"]),
  };
  if (isFnf) copy.fnf = pick(snapshot.fnf, FNF_KEYS);
  return copy;
}

module.exports = { managerCopy, TOP_LEVEL_KEYS, EMPLOYEE_KEYS, ATTENDANCE_KEYS, FNF_KEYS };
