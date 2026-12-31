const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const make = require("./resign_missing_attendance");

const row = (attendance_date, extra = {}) => ({
  employee_id: 7,
  attendance_date,
  has_correction_request: false,
  correction_request_pending: false,
  ...extra,
});

describe("resign: unregularised missing-attendance days", () => {
  it("asks the Missing Attendance report for this employee over 92 days ending on the last working date", async () => {
    let filters = null;
    const check = make({
      attendanceMissingUsecase: { MAX_RANGE_DAYS: 92, findMissingAttendance: async (f) => ((filters = f), { data: [] }) },
      today: "2024-06-05",
    });
    assert.deepEqual(await check(7, "2024-05-31"), []);
    assert.equal(filters.employee_id, 7);
    assert.equal(filters.to_date, "2024-05-31");
    assert.equal(filters.from_date, "2024-03-01");
    assert.equal(filters.today, "2024-06-05");
    assert.equal(filters.store_ids, null);
  });

  it("blocks days with no request, skips days that have one, and skips payroll-locked months", async () => {
    const check = make({
      attendanceMissingUsecase: {
        findMissingAttendance: async () => ({
          data: [
            row("2024-05-10"),
            row("2024-04-02"),
            row("2024-05-12", { has_correction_request: true, correction_request_pending: true }),
            row("2024-05-14", { has_correction_request: true }),
            row("2024-05-20", { employee_id: 8 }),
          ],
        }),
      },
      findPayrollLockedPeriods: async (rows) => {
        assert.deepEqual(rows.map((r) => r.attendance_date).sort(), ["2024-04-02", "2024-05-10"]);
        return [{ employee_id: 7, year: 2024, month: 4 }];
      },
      today: "2024-06-05",
    });
    assert.deepEqual(await check(7, "2024-05-31"), ["2024-05-10"]);
  });
});
