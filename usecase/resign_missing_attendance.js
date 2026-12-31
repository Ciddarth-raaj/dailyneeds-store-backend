const { addDays } = require("../utils/attendance_engine");
const { istToday } = require("../utils/istDate");

/**
 * RESIGN MAY NOT LEAVE ATTENDANCE UNREGULARISED.
 *
 * `findResignBlockers` already refuses a resignation while a REQUEST is
 * pending. That misses the commoner case: a day with a missing punch that
 * nobody has raised a regularisation for yet. Once the employee is inactive
 * it drops off every chasing list and is settled with the gap still in it.
 *
 * WHICH DAYS. Exactly the days the Missing Attendance report shows for this
 * employee - the report's own builder is called, so the two cannot disagree
 * about what "missing" means - over the report's widest window ending on the
 * last working date, with two exclusions:
 *
 *   - a day in a payroll-LOCKED month: nothing can be raised there any more,
 *     so blocking on it would block the resignation forever;
 *   - a day that already has a regularisation request: a pending one is
 *     refused by `findResignBlockers` with its own wording, and a decided one
 *     has been dealt with.
 *
 * Returns the blocking dates, oldest first. Writes nothing.
 */
module.exports = ({ attendanceMissingUsecase, findPayrollLockedPeriods = null, today = null }) => {
  const windowDays = Number(attendanceMissingUsecase.MAX_RANGE_DAYS) || 92;

  return async function unregularisedDays(employeeId, lastWorkingDate) {
    const id = Number(employeeId);
    const report = await attendanceMissingUsecase.findMissingAttendance({
      from_date: addDays(lastWorkingDate, -(windowDays - 1)),
      to_date: lastWorkingDate,
      today: (typeof today === "function" ? today() : today) || istToday(),
      store_ids: null,
      department_id: null,
      employee_id: id,
      work_shift_id: null,
      search: null,
    });

    const days = ((report && report.data) || []).filter(
      (row) => Number(row.employee_id) === id && !row.has_correction_request
    );
    if (days.length === 0) return [];

    let lockedMonths = new Set();
    if (typeof findPayrollLockedPeriods === "function") {
      const locked = await findPayrollLockedPeriods(
        days.map((d) => ({ employee_id: id, attendance_date: d.attendance_date }))
      );
      lockedMonths = new Set(
        (locked || []).map(
          (p) =>
            `${Number(p.year !== undefined ? p.year : p.period_year)}-${Number(
              p.month !== undefined ? p.month : p.period_month
            )}`
        )
      );
    }

    return days
      .map((d) => d.attendance_date)
      .filter((date) => !lockedMonths.has(`${Number(date.slice(0, 4))}-${Number(date.slice(5, 7))}`))
      .sort();
  };
};
