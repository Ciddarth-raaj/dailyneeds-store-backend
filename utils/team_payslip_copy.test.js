/**
 * The reporting manager's copy of a payslip carries no sensitive field.
 *
 *   node --test utils/team_payslip_copy.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { managerCopy, TOP_LEVEL_KEYS } = require("./team_payslip_copy");

const FULL = {
  schema_version: 4,
  template_version: "payslip-v3",
  document_type: "PAYSLIP",
  fnf: null,
  company: { name: "Daily Needs", address: "1 Main Rd", pf_establishment_code: "TNMAS0001", esi_establishment_code: "ESI-9", source: "x" },
  period: { year: 2026, month: 10, label: "October 2026" },
  employee: {
    employee_id: 101,
    employee_name: "Kumar",
    designation_name: "Cashier",
    store_name: "Anna Nagar",
    department_name: "Store",
    date_of_joining: "2024-01-02",
    pay_type: "BANK",
    bank_name: "SBI",
    bank_account_masked: "XXXXXX1234",
    pan_masked: "XXXXXX234F",
  },
  attendance: {
    salary_days: 26,
    monthly_gross: "15000.00",
    daily_rate: "500.00",
    approved_ot_hours: 4,
    ot_amount: "400.00",
    ot_groups: [{ secret: 1 }],
    prior_month_ot: [{ attendance_approval_request_id: 9 }],
  },
  earnings: { lines: [{ key: "basic", label: "Basic", amount: "9000.00", optional: false, extra: "x" }], total: "15400.00", salary_earnings: "15000.00" },
  deductions: { lines: [{ key: "pf", label: "PF", amount: "1800.00", optional: false }], total: "1800.00" },
  statutory: { pf_applicable: true, uan: "100200300400", pf_number: "TN/1/2", esi_applicable: true, esi_number: "3344556677", pf_wage: "15000.00" },
  final: { net_pay_before_rounding: "13600.00", net_pay_rounding: "0.00", net_pay: "13600.00" },
  informational: { balance_advance: "2000.00" },
  advance: { opening_balance: "3000.00", recovery_this_month: "1000.00", closing_balance: "2000.00" },
  employer_contribution: { employer_pf: "1800.00", total: "1950.00", monthly_ctc: "17000.00", annual_ctc: "204000.00" },
  source: { payrun_employee_id: 1, payrun_calculation_id: 2, calculation_hash: "abc" },
};

const SENSITIVE_VALUES = [
  "SBI", "XXXXXX1234", "XXXXXX234F", "BANK", "100200300400", "TN/1/2", "3344556677",
  "TNMAS0001", "ESI-9", "1 Main Rd", "2000.00", "3000.00", "1950.00", "17000.00", "204000.00", "abc",
];

describe("managerCopy", () => {
  const copy = managerCopy(FULL);
  const text = JSON.stringify(copy);

  it("has only the allowed top-level blocks", () => {
    Object.keys(copy).forEach((k) => assert.ok(TOP_LEVEL_KEYS.includes(k), `unexpected block ${k}`));
    ["statutory", "advance", "employer_contribution", "informational", "source"].forEach((k) =>
      assert.equal(copy[k], undefined, `${k} must not be in the manager's copy`)
    );
  });

  it("carries no bank, PAN, UAN, PF, ESI, advance or CTC value anywhere", () => {
    SENSITIVE_VALUES.forEach((v) => assert.ok(!text.includes(`"${v}"`), `leaked ${v}`));
    ["bank_name", "bank_account_masked", "pan_masked", "pay_type", "uan", "pf_number", "esi_number", "aadhaar"].forEach((k) =>
      assert.ok(!text.includes(`"${k}"`), `leaked key ${k}`)
    );
  });

  it("keeps who, the month, the attendance basis, every line and the net pay", () => {
    assert.equal(copy.employee.employee_name, "Kumar");
    assert.equal(copy.employee.designation_name, "Cashier");
    assert.equal(copy.period.label, "October 2026");
    assert.equal(copy.attendance.salary_days, 26);
    assert.equal(copy.attendance.ot_groups, undefined);
    assert.deepEqual(copy.earnings.lines, [{ key: "basic", label: "Basic", amount: "9000.00", optional: false }]);
    assert.equal(copy.deductions.lines[0].amount, "1800.00");
    assert.equal(copy.final.net_pay, "13600.00");
    assert.deepEqual(copy.company, { name: "Daily Needs" });
  });

  it("an F&F keeps its exit facts but not the declaration text", () => {
    const fnf = managerCopy({
      ...FULL,
      document_type: "FNF",
      fnf: { last_working_day: "2026-10-20", lop_days: 2, declaration: "I received ₹13,600", declaration_signing: "Sign", net_payable_label: "Total Net Payable" },
    });
    assert.equal(fnf.document_type, "FNF");
    assert.equal(fnf.fnf.last_working_day, "2026-10-20");
    assert.equal(fnf.fnf.declaration, undefined);
    assert.equal(fnf.fnf.declaration_signing, undefined);
  });

  it("returns null for no snapshot", () => {
    assert.equal(managerCopy(null), null);
  });
});

describe("the PDF printed from a manager's copy", () => {
  const { payslipHtml } = require("../services/payslip_pdf");
  const strip = (html) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/src="data:[^"]*"/g, "");

  it("a payslip prints its figures and no sensitive value or label", () => {
    const html = strip(payslipHtml(managerCopy(FULL), { logo: null }));
    assert.ok(html.includes("Kumar") && html.includes("13,600.00"));
    SENSITIVE_VALUES.forEach((v) => assert.ok(!html.includes(v), `printed ${v}`));
    ["Bank Name", "Bank Account", "PAN", "UAN", "PF Number", "ESI Number", "Advance", "Employer Contribution", "CTC"].forEach((label) =>
      assert.ok(!html.includes(`>${label}`), `printed the ${label} row`)
    );
  });

  it("an F&F prints its exit facts but no declaration, signature line or bank detail", () => {
    const fnf = managerCopy({
      ...FULL,
      document_type: "FNF",
      fnf: { last_working_day: "2026-10-20", lop_days: 2, net_payable_label: "Total Net Payable", net_payable_words: "Thirteen Thousand", declaration: "I received the amount", declaration_signing: "Sign after payment" },
    });
    const html = strip(payslipHtml(fnf, { logo: null }));
    assert.ok(html.includes("2026-10-20"));
    assert.ok(!html.includes("I received the amount"));
    assert.ok(!html.includes("Employee Signature"));
    SENSITIVE_VALUES.forEach((v) => assert.ok(!html.includes(v), `printed ${v}`));
  });
});
