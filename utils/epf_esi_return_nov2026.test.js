/**
 * THE NOVEMBER 2026 RETURNS, AS FILED - the payroll must produce what EPFO and
 * ESIC actually charged.
 *
 *   node --test utils/epf_esi_return_nov2026.test.js
 *
 * The November 2026 EPF and ESI sheets were reconciled line by line against
 * the uploaded ECR (return 261223704524) and the ESIC monthly contribution
 * history. Four differences came out of the payroll's arithmetic, and each is
 * pinned here with the real figures:
 *
 *   ESI employee share - ESIC rounds 0.75% UP per IP (69.31 is 70); the
 *     payroll rounded to the nearest rupee. IP total 2,463 vs ESIC 2,496.
 *   ESI low-wage exemption - tested on wage / 26 instead of wage / days paid,
 *     which exempted somebody who left on the 6th earning 385 a day.
 *   ESI employer share - ESIC charges 3.25% on the month's TOTAL wages,
 *     rounded up once: 10,742, where the per-employee figures add to 10,743.
 *   EPS - EPFO charges 8.33% on the WHOLE-RUPEE wage in the ECR: 14,808 gives
 *     1,234, where 14,807.69 gives 1,233. EPS total 38,870 vs ECR 38,871.
 *
 * And one the ECR builder already refused: a member paid nothing all month
 * must carry NCP days = days in the month (30), not the 26 base days.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const engine = require("./salary_engine");
const pfPeriod = require("./pf_period");
const calc = require("./payrun_calculation");
const S = require("./payroll_statutory_files");

/* ===================================================================== ESI */

/** [ESI wage, days paid, IP contribution ESIC charged] - the 37 IPs filed. */
const ESIC_NOV_2026 = [
  [9241, 25, 70], [8950, 24, 68], [20000, 26, 150], [9698, 26, 73], [9881, 26, 75], [9628, 26, 73],
  [9993, 26, 75], [6570, 20, 50], [9575, 25, 72], [9568, 25, 72], [9012, 24, 68], [9451, 25, 71],
  [6850, 19, 52], [8692, 24, 66], [9983, 26, 75], [5667, 15, 43], [9601, 25, 72], [9985, 26, 75],
  [9804, 26, 74], [9872, 26, 75], [6517, 18, 49], [7673, 24, 58], [9040, 26, 68], [9090, 24, 69],
  [9482, 25, 72], [6918, 18, 52], [9086, 26, 69], [9862, 26, 74], [7308, 19, 55], [7312, 20, 55],
  [7948, 26, 60], [9957, 26, 75], [2308, 6, 18], [7745, 21, 59], [8945, 24, 68], [9379, 26, 71],
  [9917, 26, 75],
];

const esi = (wage, days) => engine.calculateEsi({ esi_applicable: 1, esi_wage: wage, esi_days: days });

describe("ESI - November 2026, as ESIC charged it", () => {
  it("the employee share is 0.75% rounded UP per IP: 9,241 is 70, not 69", () => {
    assert.equal(esi(9241, 25).employee_esi, 70);
    assert.equal(esi(9881, 26).employee_esi, 75); // 74.11
    assert.equal(esi(20000, 26).employee_esi, 150); // exact stays exact
  });

  it("every one of the 37 IPs matches the ESIC return, total 2,496", () => {
    let total = 0;
    for (const [wage, days, charged] of ESIC_NOV_2026) {
      const r = esi(wage, days);
      assert.equal(r.employee_esi, charged, `wage ${wage} for ${days} days`);
      total += r.employee_esi;
    }
    assert.equal(total, 2496);
  });

  it("the low-wage exemption is on wages / DAYS PAID: 2,308 for 6 days (385 a day) pays 18", () => {
    const left = esi(2308, 6);
    assert.equal(left.employee_contribution_exempt, false);
    assert.equal(left.employee_esi, 18);
    // Genuinely low daily wage over the days paid is still exempt; the employer still pays.
    const low = esi(1000, 6); // 166.67 a day
    assert.equal(low.employee_contribution_exempt, true);
    assert.equal(low.employee_esi, 0);
    assert.ok(low.employer_esi > 0);
  });

  it("without a days figure (the Salary Master's standard month) the month is 26 days", () => {
    assert.equal(esi(4000).employee_contribution_exempt, true); // 153.85 a day
    assert.equal(esi(4600).employee_contribution_exempt, false); // 176.92 a day
  });

  it("the challan: employer 3.25% of TOTAL wages rounded up once - 10,742; total 13,238", () => {
    const wages = ESIC_NOV_2026.reduce((t, [w]) => t + w, 0);
    assert.equal(wages, 330508);
    const challan = engine.esicChallan({ total_wages: wages, ip_contribution: 2496 });
    assert.equal(challan.employer_contribution, 10742);
    assert.equal(challan.total, 13238);
  });

  it("the ESIC file's totals carry that challan, built from the stored per-IP figures", () => {
    const period = { year: 2026, month: 11, days: 30, from: "2026-11-01", to: "2026-11-30" };
    const rows = ESIC_NOV_2026.map(([wage, days], i) => {
      const r = esi(wage, days);
      return {
        employee: { employee_id: i + 1, employee_name: "Employee", esi_number: String(5519000000 + i), esi_applicable: 1 },
        calculation: {
          employee_id: i + 1,
          status: "APPROVED_LOCKED",
          is_complete: 1,
          esi_status: "APPLIED",
          salary_days: days,
          esi_wage: String(r.esi_wage),
          employee_esi: String(r.employee_esi),
          employer_esi: String(r.employer_esi),
        },
      };
    });
    const v = S.validateEsi({ period, rows });
    assert.equal(v.summary.ready, 37);
    assert.equal(v.totals.wages, 330508);
    assert.deepEqual(
      [v.totals.challan.ip_contribution, v.totals.challan.employer_contribution, v.totals.challan.total],
      [2496, 10742, 13238]
    );
  });
});

/* ===================================================================== EPF */

/** [EPF wage, EPS member] - the 49 members of the November 2026 ECR. */
const ECR_NOV_2026 = [
  [23480.77, 1], [9615.38, 1], [15000, 1], [9230.77, 1], [17000, 1], [10817.31, 1], [10000, 1], [14750, 1],
  [0, 0], [10000, 1], [14807.69, 1], [10000, 1], [10000, 1], [7692.31, 1], [18750, 1], [9615.38, 1],
  [9615.38, 0], [9230.77, 1], [9615.38, 1], [7307.69, 1], [9230.77, 1], [16000, 1], [10250, 1], [5769.23, 1],
  [12000, 1], [9615.38, 0], [10000, 1], [10000, 1], [10000, 1], [6923.08, 1], [9230.77, 1], [11721.15, 1],
  [10000, 1], [12000, 1], [9230.77, 1], [9615.38, 1], [11169.23, 1], [6923.08, 1], [10000, 1], [10000, 1],
  [7307.69, 0], [7692.31, 0], [10000, 1], [10000, 1], [2307.69, 1], [8076.92, 1], [9230.77, 1], [10000, 1],
  [10000, 1],
];

const member = (eps) => ({
  pf_applicable: 1,
  dob: eps ? "1990-06-15" : "1960-01-01", // 58+ is the EPF-only case
  date_of_joining: "2020-01-01",
  previous_eps_member: 1,
});
const november = (wage, eps) =>
  pfPeriod.calculatePfForMonth({ ...member(eps), year: 2026, month: 11, monthly_basic: wage, earned_basic: wage });

describe("EPF - November 2026, as the ECR charged it", () => {
  it("EPS is 8.33% of the whole-rupee wage: 14,807.69 is filed 14,808, EPS 1,234, ER 543", () => {
    const r = november(14807.69, 1);
    assert.equal(r.employee_pf, 1777);
    assert.equal(r.employer_eps, 1234);
    assert.equal(r.employer_epf, 543);
    assert.equal(r.pf_wage, 14807.69, "the stored wage stays exact; the ECR rounds it");
  });

  it("the same rule on the Salary Master's path", () => {
    const r = engine.calculatePf({ basic: 14807.69, ...member(1), as_of: "2026-11-30" });
    assert.equal(r.employer_eps, 1234);
    assert.equal(r.employer_epf, 543);
  });

  it("all 49 members add up to the ECR: EE 60,102, EPS 38,871, ER 21,231", () => {
    const t = { ee: 0, eps: 0, er: 0 };
    for (const [wage, eps] of ECR_NOV_2026) {
      const r = november(wage, eps);
      t.ee += r.employee_pf;
      t.eps += r.employer_eps;
      t.er += r.employer_epf;
    }
    assert.deepEqual(t, { ee: 60102, eps: 38871, er: 21231 });
  });
});

/* ================================================================ NCP days */

function payrun({ salary_days, base_days = 26, as_of = "2026-11-30" }) {
  const basic = 10000;
  const gross = 15000;
  const daily = Math.round((gross / 26) * 100) / 100;
  return calc.computeCalculation({
    snapshot: {
      monthly_gross: gross,
      basic,
      conveyance: 2500,
      hra: 2500,
      special_allowance: 0,
      pf_applicable: 1,
      esi_applicable: 0,
      pay_type: "BANK",
      date_of_joining: "2020-01-01",
      resignation_date: null,
    },
    attendance: {
      attendance_monthly_payroll_id: 1,
      payroll_version: 1,
      is_final: 1,
      salary_days,
      base_days,
      extra_days: 0,
      salary_day_earnings: Math.round(daily * salary_days * 100) / 100,
      extra_day_earnings: 0,
      shortage_minutes: 0,
      missing_minute_deduction: 0,
      approved_ot_minutes: 0,
      approved_ot_earnings: 0,
    },
    nrm: calc.resolveEffectiveNrm([{ nrm_minutes: 480, break_allowance_source: "SHIFT", day_count: 26, approved_ot_minutes: 0 }]),
    amounts: {},
    statutory: { dob: "1990-06-15", previous_eps_member: 1 },
    as_of,
  });
}

describe("NCP days - as the ECR files them", () => {
  it("a member paid nothing all month carries NCP = the days in the month (30 in November), not 26", () => {
    const r = payrun({ salary_days: 0 });
    assert.equal(r.pf_status, "APPLIED");
    assert.equal(Number(r.pf_wage), 0);
    assert.equal(r.ncp_days, 30);
  });

  it("a part month is still base days less salary days", () => {
    assert.equal(payrun({ salary_days: 22 }).ncp_days, 4);
  });
});
