const logger = require("../utils/logger");
const { applyDefaultPaymentType } = require("../utils/payment_type");

/**
 * Stage 0C / C2 — the local employee master.
 *
 * From C2 onward dnds.co.in owns the employee lifecycle. This layer holds the
 * SQL for the four HR actions - create, edit, resign, rejoin - and the reads
 * the HR screens need. It does NOT decide anything about employment periods:
 * every transition is decided by the C1c reconciler, which this repository's
 * transaction is handed to so that the master change and the period it
 * implies commit or roll back together.
 *
 * IDENTITY. `new_employee.employee_id` is `INT NOT NULL AUTO_INCREMENT
 * PRIMARY KEY`, so the database already has a concurrency-safe, restart-safe,
 * non-reusing allocator and C2 adds no second one: a local create omits the
 * column and takes `insertId`. Two simultaneous creates cannot collide,
 * because InnoDB serialises the counter; the value is persisted across
 * restarts on MySQL 8.0+; and it is never handed out twice. No existing
 * employee is renumbered. See the C2 migration for the one-time seed that
 * puts the counter above the historical maximum.
 *
 * `employee_id` never appears in an UPDATE in this file. It is the identity
 * invariant, and the edit path cannot reach it.
 */

/** Columns HR may edit. Deliberately excludes everything lifecycle-controlled. */
const EDITABLE_FIELDS = [
  "employee_name",
  "father_name",
  "dob",
  "gender",
  "marital_status",
  "marriage_date",
  "spouse_name",
  "permanent_address",
  "residential_address",
  "primary_contact_number",
  "alternate_contact_number",
  "email_id",
  "blood_group",
  "qualification",
  "introducer_name",
  "introducer_details",
  "previous_experience",
  "additional_course",
  "uniform_qty",
  "employee_image",
  "telegram_username",
  "online_portal",
  "store_id",
  "department_id",
  "designation_id",
  "shift_id",
  // Classification only. On this list because Employment Details is where HR
  // records them, under the SAME `employee_edit` key and the same branch
  // scope as branch, department and designation - no new permission and no
  // second edit path. The usecase checks the value against
  // `utils/employment_classification.js` before it reaches the column.
  "employment_type",
  "grade",
  // EXTRA BREAK HOURS. An Employment Details field like the two above, under
  // the SAME `employee_edit` key, the same branch scope and the same edit
  // path - the task's permission model, not a new one. Unlike them it DOES
  // decide something: the attendance engine adds it to the day's allowed
  // break on a four-or-more-punch day. The usecase checks the value against
  // `utils/employee_extra_break.js` before it reaches the column, and
  // changing it recalculates nothing by itself, exactly as changing the
  // Special Break Duration Override does not.
  "extra_break_hours",
  // BUS FARE PER PRESENT DAY, for Contract employees: paid to the contractor
  // on the Cash Payment Excel's Contract Employees sheet, never salary. The
  // usecase checks it against `utils/employee_bus_fare.js`.
  "bus_fare_per_day",
];

/**
 * Editing any of these changes what a token is allowed to do, because the
 * auth middleware and the permission cache read designation and store from
 * the session. An existing JWT would otherwise keep the old authorisation
 * until it expired.
 */
const SECURITY_RELEVANT_FIELDS = ["designation_id", "store_id"];

/**
 * Never settable through the generic edit path. `status`, the two dates and
 * the identity are lifecycle state, owned by create / resign / rejoin.
 */
const LIFECYCLE_CONTROLLED_FIELDS = [
  "employee_id",
  "status",
  "date_of_joining",
  "resignation_date",
  "period_no",
  "period_state",
  "joined_on",
  "ended_on",
];

/** The canonical status values the application already uses. */
const STATUS = { ACTIVE: 1, INACTIVE: 0 };

/* --------------------------------------------------------- pool plumbing -- */
const getConnectionAsync = (db) =>
  new Promise((resolve, reject) =>
    db.getConnection((err, connection) => (err ? reject(err) : resolve(connection)))
  );
const queryAsync = (conn, sql, params) =>
  new Promise((resolve, reject) =>
    conn.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)))
  );
const beginAsync = (conn) =>
  new Promise((resolve, reject) => conn.beginTransaction((err) => (err ? reject(err) : resolve())));
const commitAsync = (conn) =>
  new Promise((resolve, reject) => conn.commit((err) => (err ? reject(err) : resolve())));
const rollbackAsync = (conn) => new Promise((resolve) => conn.rollback(() => resolve()));

class EmployeeMasterRepository {
  constructor(db) {
    this.db = db;
  }

  _log(code, err, ref = {}) {
    logger.Log({
      level: logger.LEVEL.ERROR,
      component: "REPOSITORY.EMPLOYEE_MASTER",
      code: `REPOSITORY.EMPLOYEE_MASTER.${code}`,
      description: err.toString(),
      category: "",
      ref,
    });
  }

  /**
   * One transaction on one pooled connection, shaped exactly like the C1c
   * repository's so the same `tx` object can be handed straight to the
   * reconciler. That is what makes "master change + period change" one
   * logical operation rather than two hopeful ones.
   */
  async withTransaction(fn) {
    let conn;
    try {
      conn = await getConnectionAsync(this.db);
    } catch (err) {
      this._log("GET-CONNECTION", err);
      throw err;
    }
    const tx = { query: (sql, params) => queryAsync(conn, sql, params) };
    try {
      await beginAsync(conn);
    } catch (err) {
      conn.release();
      this._log("BEGIN", err);
      throw err;
    }
    try {
      const result = await fn(tx);
      await commitAsync(conn);
      return result;
    } catch (err) {
      await rollbackAsync(conn);
      this._log("TRANSACTION", err);
      throw err;
    } finally {
      conn.release();
    }
  }

  /* ------------------------------------------------------------- writes -- */

  /**
   * Creates the employee row and returns the id the DATABASE allocated.
   * `employee_id` is deliberately absent from the column list: supplying it
   * is what would create a race, and AUTO_INCREMENT is what removes one.
   */
  async createEmployee(tx, rawFields) {
    // THE PAYMENT ROUTE DEFAULT, APPLIED AT THE WRITE. A create that says
    // nothing about how this person is paid means Cash, not "unknown" - see
    // `utils/payment_type.js`. It is done here, in the repository, because
    // this is the last thing every Add Employee path crosses: the onboarding
    // wizard, a rehearsal script and any future caller of the usecase all
    // arrive at this INSERT, so none of them can diverge. An explicitly
    // supplied Bank is preserved untouched.
    const fields = applyDefaultPaymentType(rawFields);
    const columns = Object.keys(fields);
    if (columns.includes("employee_id")) {
      throw new Error("createEmployee must not be given an employee_id; the database allocates it");
    }
    const res = await tx.query(
      `INSERT INTO new_employee (${columns.map((c) => `\`${c}\``).join(", ")})
       VALUES (${columns.map(() => "?").join(", ")})`,
      columns.map((c) => fields[c])
    );
    return res.insertId;
  }

  /**
   * Append one dated row to the A0 shift-assignment history.
   *
   * WHY ADD EMPLOYEE NEEDS THIS. `new_employee.default_work_shift_id` is
   * current state and is what the Shift Assignment screen reads; the
   * attendance engine, the dashboard and payroll resolve a DATE against
   * `employee_work_shift_assignment` instead, and refuse to fall back to the
   * live column (see `utils/shiftResolution.js`). Writing one without the
   * other is therefore an employee who looks assigned on one screen and
   * resolves to NO_SHIFT_FOR_DATE on every other - which is exactly what
   * Add Employee did until now, for every employee created after A0 ran.
   *
   * INSERT, never UPDATE, like every other row in that table: history is
   * appended so that what payroll believed on the day it ran survives a
   * later correction.
   */
  async appendShiftAssignment(tx, { employee_id, work_shift_id, effective_from, source, note, created_by }) {
    const res = await tx.query(
      `INSERT INTO employee_work_shift_assignment
         (employee_id, work_shift_id, effective_from, source, note, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        employee_id,
        work_shift_id,
        effective_from,
        source,
        note === undefined ? null : note,
        created_by === undefined ? null : created_by,
      ]
    );
    return res.insertId;
  }

  /** Locks the master row, so two HR actions on one employee serialise. */
  async lockEmployee(tx, employeeId) {
    const rows = await tx.query(
      // The Personal Details columns are selected too, because the mandatory
      // rules are judged on the row the save will PRODUCE - what is stored
      // now with the patch applied - so that saving one field does not
      // require the other nine to be resent. They are read under the same
      // lock as everything else; no new query and no second round trip.
      `SELECT employee_id, employee_name, status, resignation_date,
              DATE_FORMAT(date_of_joining, '%Y-%m-%d') AS date_of_joining,
              store_id, designation_id, department_id, shift_id,
              father_name, dob, gender, blood_group, marital_status, marriage_date,
              spouse_name, primary_contact_number, alternate_contact_number, email_id,
              permanent_address, residential_address
         FROM new_employee WHERE employee_id = ? FOR UPDATE`,
      [employeeId]
    );
    return rows && rows[0] ? rows[0] : null;
  }

  /** A partial update of ordinary HR fields. Refuses anything lifecycle-owned. */
  async updateEmployee(tx, employeeId, fields) {
    const columns = Object.keys(fields);
    if (columns.length === 0) return 0;
    for (const c of columns) {
      if (LIFECYCLE_CONTROLLED_FIELDS.includes(c)) {
        throw new Error(`'${c}' is lifecycle-controlled and cannot be set through an edit`);
      }
      if (!EDITABLE_FIELDS.includes(c)) {
        throw new Error(`'${c}' is not an editable employee field`);
      }
    }
    const res = await tx.query(
      `UPDATE new_employee SET ${columns.map((c) => `\`${c}\` = ?`).join(", ")}
        WHERE employee_id = ?`,
      [...columns.map((c) => fields[c]), employeeId]
    );
    return res.affectedRows;
  }

  /**
   * Corrects the joining date of the CURRENT spell. The only write to
   * `date_of_joining` outside create / rejoin, and it goes through the
   * usecase's joining-date correction, which also moves the period's
   * `joined_on` in the same transaction so the two never disagree.
   */
  async setJoiningDate(tx, employeeId, joinedOn) {
    const res = await tx.query(`UPDATE new_employee SET date_of_joining = ? WHERE employee_id = ?`, [
      joinedOn,
      employeeId,
    ]);
    return res.affectedRows;
  }

  /**
   * Marks the employee as having left. Guarded by `status = ?` in the WHERE
   * so a second concurrent resignation affects zero rows rather than
   * overwriting the first one's date; the caller checks affectedRows.
   */
  async markResigned(tx, employeeId, endedOn) {
    const res = await tx.query(
      `UPDATE new_employee SET status = ?, resignation_date = ?
        WHERE employee_id = ? AND status = ?`,
      [STATUS.INACTIVE, endedOn, employeeId, STATUS.ACTIVE]
    );
    return res.affectedRows;
  }

  /**
   * What is still waiting on a decision for this employee: every PENDING
   * attendance request (regularisation, OT, shift change, permission) and a
   * PENDING salary proposal. Resign refuses while any exists - once somebody
   * is inactive these drop out of the approvers' queues and nobody can
   * settle them. One row per kind, with the dates involved.
   */
  async findResignBlockers(tx, employeeId) {
    return tx.query(
      `SELECT request_type AS kind, COUNT(*) AS n,
              DATE_FORMAT(MIN(attendance_date), '%Y-%m-%d') AS first_date,
              DATE_FORMAT(MAX(attendance_date), '%Y-%m-%d') AS last_date
         FROM attendance_approval_request
        WHERE requested_for_employee_id = ? AND status = 'PENDING'
        GROUP BY request_type
       UNION ALL
       SELECT 'SALARY' AS kind, COUNT(*) AS n,
              DATE_FORMAT(MIN(effective_from), '%Y-%m-%d') AS first_date,
              DATE_FORMAT(MAX(effective_from), '%Y-%m-%d') AS last_date
         FROM employee_salary
        WHERE employee_id = ? AND status = 'PENDING'
       HAVING COUNT(*) > 0`,
      [employeeId, employeeId]
    );
  }

  /**
   * Marks the employee as employed again, and moves `date_of_joining` to the
   * rejoin date - that column describes the CURRENT spell, which is now the
   * new one. The historical value is not lost: it is already recorded on the
   * earlier period, which nothing here touches.
   */
  async markRejoined(tx, employeeId, joinedOn) {
    const res = await tx.query(
      `UPDATE new_employee SET status = ?, resignation_date = NULL, date_of_joining = ?
        WHERE employee_id = ? AND status <> ?`,
      [STATUS.ACTIVE, joinedOn, employeeId, STATUS.ACTIVE]
    );
    return res.affectedRows;
  }

  /**
   * The supporting resignation record, linked to the employee and the period
   * it belongs to. Only ever written for a resignation C2 itself performed,
   * where both links are known; the old name-keyed rows are never touched.
   */
  async createResignationRecord(tx, { employee_id, period_id, employee_name, reason, reason_type, resignation_date }) {
    const res = await tx.query(
      `INSERT INTO resignation
         (employee_id, period_id, employee_name, reason, reason_type, resignation_date)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [employee_id, period_id, employee_name, reason, reason_type, resignation_date]
    );
    return res.insertId;
  }

  /* ------------------------------------------ resignation date & payroll */

  /**
   * HAS THIS EMPLOYEE'S SALARY FOR THE MONTH BEEN PROCESSED? Yes when their
   * month's calculation is APPROVED_LOCKED (the one lock state - see
   * `utils/attendance_payroll_lock.js`) or the whole month is LOCKED in
   * `payrun_period`. A resignation date may not be put into such a month.
   */
  async isSalaryProcessed(tx, employeeId, year, month) {
    const rows = await tx.query(
      `SELECT 1 AS hit FROM payrun_employee_calculation
        WHERE employee_id = ? AND period_year = ? AND period_month = ? AND status = 'APPROVED_LOCKED'
       UNION ALL
       SELECT 1 AS hit FROM payrun_period
        WHERE period_year = ? AND period_month = ? AND status = 'LOCKED'
       LIMIT 1`,
      [employeeId, year, month, year, month]
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  /**
   * AN EXITED EMPLOYEE IS PAID IN CASH BY DEFAULT. When the exit month is
   * already initialized, its payrun row is moved from BANK to CASH, with an
   * audit row. A pay type somebody chose for the month (MANUAL) is left as it
   * is. Only called for a month whose salary is not processed.
   *
   * @returns {boolean} whether a row was changed
   */
  async defaultExitMonthPayTypeToCash(tx, employeeId, year, month, changedBy = null) {
    const rows = await tx.query(
      `SELECT payrun_employee_id, pay_type
         FROM payrun_employee
        WHERE period_year = ? AND period_month = ? AND employee_id = ?
          AND pay_type = 'BANK' AND pay_type_source = 'EMPLOYEE_MASTER'
        FOR UPDATE`,
      [year, month, employeeId]
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return false;
    await tx.query(
      `UPDATE payrun_employee SET pay_type = 'CASH' WHERE payrun_employee_id = ?`,
      [row.payrun_employee_id]
    );
    await tx.query(
      `INSERT INTO payrun_employee_pay_type_audit
              (payrun_employee_id, period_year, period_month, employee_id,
               old_pay_type, new_pay_type, changed_by)
       VALUES (?, ?, ?, ?, 'BANK', 'CASH', ?)`,
      [row.payrun_employee_id, year, month, employeeId, changedBy]
    );
    return true;
  }

  /**
   * The payroll months that were taken WITH this resignation date: every
   * payrun snapshot carrying it, with whether that month's pay is locked.
   */
  async listPayrunRowsWithResignation(tx, employeeId, resignationDate) {
    return tx.query(
      `SELECT pe.payrun_employee_id, pe.period_year, pe.period_month,
              (c.status = 'APPROVED_LOCKED' OR pp.status = 'LOCKED') AS processed
         FROM payrun_employee pe
         LEFT JOIN payrun_employee_calculation c ON c.payrun_employee_id = pe.payrun_employee_id
         LEFT JOIN payrun_period pp ON pp.period_year = pe.period_year AND pp.period_month = pe.period_month
        WHERE pe.employee_id = ? AND pe.resignation_date = ?
        FOR UPDATE`,
      [employeeId, resignationDate]
    );
  }

  /** Moves the snapshots of UNPROCESSED months only; the caller has refused processed ones. */
  async moveUnprocessedPayrunResignation(tx, employeeId, fromDate, toDate, payrunEmployeeIds) {
    if (!Array.isArray(payrunEmployeeIds) || payrunEmployeeIds.length === 0) return 0;
    const res = await tx.query(
      `UPDATE payrun_employee SET resignation_date = ?
        WHERE employee_id = ? AND resignation_date = ? AND payrun_employee_id IN (?)`,
      [toDate, employeeId, fromDate, payrunEmployeeIds]
    );
    return res.affectedRows;
  }

  /** The F&F case opened for this exit date, if any. */
  async findFnfCase(tx, employeeId, exitDate) {
    const rows = await tx.query(
      `SELECT fnf_settlement_id, status FROM employee_fnf_settlement
        WHERE employee_id = ? AND exit_date = ? FOR UPDATE`,
      [employeeId, exitDate]
    );
    return rows && rows[0] ? rows[0] : null;
  }

  /** Moves a PENDING F&F case to the corrected exit date. */
  async moveFnfCase(tx, fnfSettlementId, toDate) {
    const res = await tx.query(
      `UPDATE employee_fnf_settlement SET exit_date = ?
        WHERE fnf_settlement_id = ? AND status = 'PENDING'`,
      [toDate, fnfSettlementId]
    );
    return res.affectedRows;
  }

  /** An ACTIVE employee has no resignation date; one left by an unrecorded rejoin is cleared. */
  async clearResignationDate(tx, employeeId) {
    const res = await tx.query(
      `UPDATE new_employee SET resignation_date = NULL WHERE employee_id = ? AND status = ?`,
      [employeeId, STATUS.ACTIVE]
    );
    return res.affectedRows;
  }

  /** The corrected date on the master row of an employee who has left. */
  async setResignationDate(tx, employeeId, resignationDate) {
    const res = await tx.query(
      `UPDATE new_employee SET resignation_date = ? WHERE employee_id = ? AND status <> ?`,
      [resignationDate, employeeId, STATUS.ACTIVE]
    );
    return res.affectedRows;
  }

  /** The supporting resignation rows of that period carry the same date. */
  async setResignationRecordDate(tx, employeeId, periodId, resignationDate) {
    const res = await tx.query(
      `UPDATE resignation SET resignation_date = ? WHERE employee_id = ? AND period_id = ?`,
      [resignationDate, employeeId, periodId]
    );
    return res.affectedRows;
  }

  /**
   * Stage 0A revocation, inside the caller's transaction so a rollback undoes it.
   *
   * Addressed by `employee_id`, so it carries the same two exclusions the
   * user repository's employee-scoped writes carry: the break-glass account,
   * and an INTEGRATION account that holds this employee_id only because it
   * was provisioned against the employee. An HR edit to a person's record is
   * not a reason to revoke a machine's token.
   */
  async bumpTokenValidFrom(tx, employeeId) {
    const res = await tx.query(
      "UPDATE `user` SET `token_valid_from` = NOW() WHERE `employee_id` = ? " +
        "AND `is_system_account` = 0 AND `is_service_account` = 0",
      [employeeId]
    );
    return res.affectedRows;
  }

  /* -------------------------------------------------------------- reads -- */

  /** The employee's periods, oldest first. No sensitive column is selected. */
  async getPeriods(employeeId) {
    return this._read(
      "GET-PERIODS",
      `SELECT period_id, period_no, period_state,
              DATE_FORMAT(joined_on, '%Y-%m-%d') AS joined_on,
              DATE_FORMAT(ended_on, '%Y-%m-%d')  AS ended_on,
              end_reason_type, end_note, source, needs_review, created_at
         FROM employee_employment_period
        WHERE employee_id = ? ORDER BY period_no`,
      [employeeId]
    );
  }

  async getEvents(employeeId) {
    return this._read(
      "GET-EVENTS",
      `SELECT event_id, period_id, event_type,
              JSON_UNQUOTE(JSON_EXTRACT(detail_json, '$.reason')) AS reason,
              actor_employee_id, created_at
         FROM employee_lifecycle_event
        WHERE employee_id = ? ORDER BY event_id`,
      [employeeId]
    );
  }

  /**
   * The header for the HR history screen. Every column is named, and the
   * list is checked by test against the B3 sensitive-field list, so a future
   * join cannot quietly add salary or a bank account to this response.
   */
  async getEmployeeHeader(employeeId) {
    const rows = await this._read(
      "GET-HEADER",
      `SELECT ne.employee_id, ne.employee_name, ne.status,
              DATE_FORMAT(ne.date_of_joining, '%Y-%m-%d') AS date_of_joining,
              DATE_FORMAT(ne.resignation_date, '%Y-%m-%d') AS resignation_date,
              ne.store_id, ne.designation_id, ne.department_id, ne.shift_id,
              o.outlet_nickname, d.designation_name, dep.department_name
         FROM new_employee ne
         LEFT JOIN outlets o     ON o.outlet_id = ne.store_id
         LEFT JOIN designation d ON d.designation_id = ne.designation_id
         LEFT JOIN department dep ON dep.department_id = ne.department_id
        WHERE ne.employee_id = ?`,
      [employeeId]
    );
    return rows && rows[0] ? rows[0] : null;
  }

  /* ------------------------------------------------ attendance required -- */

  /**
   * Whether biometric attendance is expected of this employee.
   *
   * DELIBERATELY NOT ON `EDITABLE_FIELDS`. That allowlist is what the
   * `employee_edit` route may write, and `employee_edit` is HR's key; this
   * switch is administrators only. Keeping it off the list means the generic
   * edit path refuses it by name ("not an editable employee field") without
   * any extra check, and the only way in is the dedicated action below.
   */
  async getAttendanceRequired(employeeId) {
    const rows = await this._read(
      "GET-ATTENDANCE-REQUIRED",
      `SELECT employee_id, employee_name, attendance_required
         FROM new_employee WHERE employee_id = ?`,
      [employeeId]
    );
    if (!rows || !rows[0]) return null;
    return {
      employee_id: Number(rows[0].employee_id),
      employee_name: rows[0].employee_name,
      attendance_required: Number(rows[0].attendance_required) === 1,
    };
  }

  /**
   * Set it. `changedRows` distinguishes a real change from setting it to
   * what it already was, which is a legitimate no-op and not an error.
   */
  async setAttendanceRequired(tx, employeeId, required) {
    const res = await tx.query(
      "UPDATE new_employee SET attendance_required = ? WHERE employee_id = ?",
      [required ? 1 : 0, employeeId]
    );
    return { matched: Number(res.affectedRows || 0), changed: Number(res.changedRows || 0) };
  }

  /* ------------------------------------------------- payroll eligible ---- */

  /**
   * Whether this employee is paid through DnDS payroll (Salary Not
   * Applicable when 0). DELIBERATELY NOT ON `EDITABLE_FIELDS`, for the reason
   * `attendance_required` is not: the switch is administrators only, and the
   * generic edit path must refuse it by name.
   */
  async getPayrollEligible(employeeId) {
    const rows = await this._read(
      "GET-PAYROLL-ELIGIBLE",
      `SELECT employee_id, employee_name, payroll_eligible
         FROM new_employee WHERE employee_id = ?`,
      [employeeId]
    );
    if (!rows || !rows[0]) return null;
    return {
      employee_id: Number(rows[0].employee_id),
      employee_name: rows[0].employee_name,
      payroll_eligible: Number(rows[0].payroll_eligible) === 1,
    };
  }

  /** The current value, read under lock in the change's own transaction. */
  async readPayrollEligibleForUpdate(tx, employeeId) {
    const rows = await tx.query(
      "SELECT payroll_eligible FROM new_employee WHERE employee_id = ? FOR UPDATE",
      [employeeId]
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    return row ? Number(row.payroll_eligible) === 1 : null;
  }

  /** One append-only audit row per real change. */
  async insertPayrollEligibleAudit(tx, { employeeId, oldValue, newValue, changedBy, changedByUserId }) {
    await tx.query(
      `INSERT INTO employee_payroll_eligible_audit
         (employee_id, old_value, new_value, changed_by, changed_by_user_id)
       VALUES (?, ?, ?, ?, ?)`,
      [employeeId, oldValue ? 1 : 0, newValue ? 1 : 0, changedBy, changedByUserId]
    );
  }

  /** The change history, newest first, with the acting employee's name. */
  async listPayrollEligibleAudit(employeeId, limit = 20) {
    const rows = await this._read(
      "LIST-PAYROLL-ELIGIBLE-AUDIT",
      `SELECT a.audit_id, a.old_value, a.new_value, a.changed_by, a.changed_by_user_id,
              DATE_FORMAT(a.changed_at, '%Y-%m-%d %H:%i:%s') AS changed_at,
              actor.employee_name AS changed_by_name
         FROM employee_payroll_eligible_audit a
         LEFT JOIN new_employee actor ON actor.employee_id = a.changed_by
        WHERE a.employee_id = ?
        ORDER BY a.changed_at DESC, a.audit_id DESC
        LIMIT ?`,
      [employeeId, limit]
    );
    return (rows || []).map((r) => ({
      audit_id: Number(r.audit_id),
      old_value: Number(r.old_value) === 1,
      new_value: Number(r.new_value) === 1,
      changed_by: r.changed_by === null ? null : Number(r.changed_by),
      changed_by_user_id: r.changed_by_user_id === null ? null : Number(r.changed_by_user_id),
      changed_by_name: r.changed_by_name || null,
      changed_at: r.changed_at,
    }));
  }

  /**
   * The payroll months this employee is already initialized into, newest
   * first. Read only so the profile can say, before Yes -> No, that those
   * months stay exactly as they are.
   */
  async listInitializedPayrollMonths(employeeId, limit = 24) {
    const rows = await this._read(
      "LIST-INITIALIZED-PAYROLL-MONTHS",
      `SELECT period_year, period_month
         FROM payrun_employee
        WHERE employee_id = ?
        ORDER BY period_year DESC, period_month DESC
        LIMIT ?`,
      [employeeId, limit]
    );
    return (rows || []).map((r) => ({ year: Number(r.period_year), month: Number(r.period_month) }));
  }

  async setPayrollEligible(tx, employeeId, eligible) {
    const res = await tx.query(
      "UPDATE new_employee SET payroll_eligible = ? WHERE employee_id = ?",
      [eligible ? 1 : 0, employeeId]
    );
    return { matched: Number(res.affectedRows || 0), changed: Number(res.changedRows || 0) };
  }

  /* -------------------------------------------------- location scope ---- */

  /**
   * Whether this employee's duty is tied to one outlet.
   *
   * DELIBERATELY NOT ON `EDITABLE_FIELDS`, for the same reason
   * `attendance_required` is not: that allowlist is what the `employee_edit`
   * route may write and `employee_edit` is HR's key, while this switch is
   * administrators only. Keeping it off the list means the generic edit path
   * refuses it by name without any extra check, and the only way in is the
   * dedicated action below.
   *
   * `store_id` IS NOT TOUCHED HERE AND MUST NOT BE. It remains the owning
   * branch, which every authorization scope reads; clearing it for a roaming
   * employee would make that person invisible to their own manager.
   */
  async getWorksAllLocations(employeeId) {
    const rows = await this._read(
      "GET-WORKS-ALL-LOCATIONS",
      `SELECT employee_id, employee_name, store_id, works_all_locations
         FROM new_employee WHERE employee_id = ?`,
      [employeeId]
    );
    if (!rows || !rows[0]) return null;
    return {
      employee_id: Number(rows[0].employee_id),
      employee_name: rows[0].employee_name,
      store_id: rows[0].store_id === null || rows[0].store_id === undefined ? null : Number(rows[0].store_id),
      works_all_locations: Number(rows[0].works_all_locations) === 1,
    };
  }

  /**
   * Set it. `changedRows` distinguishes a real change from setting it to what
   * it already was, which is a legitimate no-op and not an error.
   */
  async setWorksAllLocations(tx, employeeId, roaming) {
    const res = await tx.query(
      "UPDATE new_employee SET works_all_locations = ? WHERE employee_id = ?",
      [roaming ? 1 : 0, employeeId]
    );
    return { matched: Number(res.affectedRows || 0), changed: Number(res.changedRows || 0) };
  }

  /**
   * Candidates for the pre-create duplicate warning.
   *
   * A COARSE FILTER, not the decision. It casts a slightly wide net in SQL -
   * exact mobile, exact date of birth, or any employee sharing a name token -
   * and the usecase scores what comes back. Doing the judging in SQL would
   * mean encoding the weighting in a WHERE clause, where it cannot be tested
   * or explained to HR.
   *
   * Active AND inactive employees are searched: an inactive match is the more
   * important one, because that is the case where a second employee_id would
   * otherwise be created for somebody who should be rejoined.
   *
   * Selects only what the warning shows. No salary, no bank, no Aadhaar - a
   * warning about a possible duplicate is not an excuse to read somebody's
   * record.
   */
  /**
   * THE DUPLICATE SEARCH IS COMPANY-WIDE, AND DELIBERATELY SO.
   *
   * A duplicate that matters most is precisely the one at ANOTHER branch: the
   * person who left Moolakulam and is being onboarded again at Kathirkamam.
   * Restricting this query to the caller's branches would have hidden exactly
   * the case it exists to catch and made the onboarding screen say "no
   * duplicate found" when there is one.
   *
   * BRANCH SCOPE IS APPLIED TO THE ANSWER, NOT THE QUESTION. The usecase
   * partitions what comes back: a match inside the caller's branches is
   * returned in full, and one outside is reduced to the fact that it exists -
   * no id, no name, no branch, no designation. `store_id` is selected below so
   * that partition can be made; it is not returned to a scoped caller.
   */
  async findPossibleDuplicates(
    { name_tokens = [], contact = null, dob = null },
    limit = 25
  ) {
    const clauses = [];
    const params = [];

    if (contact) {
      clauses.push("REPLACE(REPLACE(ne.primary_contact_number, ' ', ''), '-', '') = ?");
      params.push(contact);
    }
    if (dob) {
      clauses.push("DATE_FORMAT(ne.dob, '%Y-%m-%d') = ?");
      params.push(dob);
    }
    for (const token of name_tokens) {
      clauses.push("ne.employee_name LIKE ?");
      params.push(`%${token}%`);
    }
    if (clauses.length === 0) return [];

    return this._read(
      "FIND-POSSIBLE-DUPLICATES",
      `SELECT ne.employee_id, ne.employee_name, ne.status,
              DATE_FORMAT(ne.dob, '%Y-%m-%d') AS dob,
              ne.primary_contact_number,
              ne.store_id, ne.designation_id,
              o.outlet_nickname, d.designation_name,
              p.period_no  AS latest_period_no,
              p.period_state AS latest_period_state,
              DATE_FORMAT(p.ended_on, '%Y-%m-%d') AS last_ended_on
         FROM new_employee ne
         LEFT JOIN outlets o     ON o.outlet_id = ne.store_id
         LEFT JOIN designation d ON d.designation_id = ne.designation_id
         LEFT JOIN employee_employment_period p
                ON p.employee_id = ne.employee_id
               AND p.period_no = ( SELECT MAX(period_no) FROM employee_employment_period
                                    WHERE employee_id = ne.employee_id )
        WHERE ${clauses.join(" OR ")}
        ORDER BY ne.employee_id
        LIMIT ?`,
      [...params, Number(limit)]
    );
  }

  /**
   * Whether the statutory DECISION has been recorded for each employee -
   * never what it was.
   *
   * Employee onboarding is finished by HR, not by the manager who creates the
   * record, so a screen needs to know which employees are still waiting on
   * HR. The PF and ESI applicability flags are the existing, C3 answer to
   * "has anybody been asked about this yet": NULL means nobody has, and a
   * value - either value - means somebody has. That is a completeness fact,
   * so this returns two booleans per employee and no column value at all.
   *
   * `pf_applicable` and `esi_applicable` ARE SENSITIVE UNDER B3 and stay
   * inside the database: the comparison happens in SQL and only the 1/0 of
   * "recorded" comes back. A number is deliberately NOT part of the test -
   * a UAN is routinely pending for weeks after joining, and the profile
   * already treats a missing one as ordinary rather than outstanding.
   *
   * THE `*_not_applicable` PAIR IS THE SAME KIND OF FACT, ONE STEP FINER.
   * The Pending HR queue has to distinguish "nobody has been asked" from
   * "asked, and this employee is not in the scheme", because only the first
   * is work for somebody. It is still a comparison made in SQL - the column
   * value itself never leaves the database - but it DOES disclose which of
   * the two answers was given, so the usecase above only passes it on to a
   * caller holding `view_employee_sensitive`. Everyone else sees the same
   * "decided / not decided" the flag pair has always carried.
   */
  async getStatutoryDecisionsMany(employeeIds) {
    if (!Array.isArray(employeeIds) || employeeIds.length === 0) return [];
    return this._read(
      "GET-STATUTORY-DECISIONS-MANY",
      `SELECT employee_id,
              (pf_applicable IS NOT NULL)  AS pf_decided,
              (esi_applicable IS NOT NULL) AS esi_decided,
              (pf_applicable = 0)          AS pf_not_applicable,
              (esi_applicable = 0)         AS esi_not_applicable
         FROM new_employee WHERE employee_id IN (?)`,
      [employeeIds]
    );
  }

  /**
   * HOW EACH EMPLOYEE IS PAID - recorded or not, and by which route. Never
   * an account, a name or a number.
   *
   * The Payroll column on the Pending HR queue asks "can this employee
   * actually be paid this month", and the first thing that has to be true is
   * that somebody has said HOW. `payment_type` is the M1 decision the Payment
   * Details section records - 1 Bank, 2 Cash, NULL nobody has said - and it is
   * the reason the bank account is asked for at all.
   *
   * WHY THE ROUTE AND NOT JUST "RECORDED". A cash-paid employee has no
   * account to verify, so requiring a payroll-ready bank account of them would
   * be work nobody will ever do; a bank-paid employee without a verified
   * account cannot be paid at all. Those are different answers, so the caller
   * needs to know which route was chosen, not merely that a choice exists.
   *
   * IT IS THE SAME SHAPE AS THE STATUTORY READ ABOVE, AND FOR THE SAME
   * REASON: `payment_type` is sensitive under B3, so the comparison is made
   * in SQL and only the 1/0 of "recorded" and "is cash" comes back. The
   * column value itself never leaves the database.
   */
  async getPayrollConfigMany(employeeIds) {
    if (!Array.isArray(employeeIds) || employeeIds.length === 0) return [];
    return this._read(
      "GET-PAYROLL-CONFIG-MANY",
      `SELECT employee_id,
              (payment_type IS NOT NULL) AS payment_type_recorded,
              (payment_type = 2)         AS pays_in_cash
         FROM new_employee WHERE employee_id IN (?)`,
      [employeeIds]
    );
  }

  /**
   * The review queue: periods C1b or C1c could not date. Read-only, and
   * nothing here repairs anything - the 518 historical rows stay exactly as
   * they are until the archived Digisme export is imported.
   */
  /**
   * @param storeIds null for no restriction; otherwise the caller's authorized
   *   branches, with `[]` meaning none. The join to `new_employee` exists only
   *   to reach `store_id` - no employee column is selected through it, so the
   *   response shape is unchanged.
   */
  async getReviewList({ limit = 200, offset = 0, storeIds = null } = {}) {
    if (storeIds !== null && storeIds !== undefined && (!Array.isArray(storeIds) || storeIds.length === 0)) {
      return [];
    }
    const scoped = Array.isArray(storeIds) && storeIds.length > 0;
    return this._read(
      "GET-REVIEW-LIST",
      `SELECT p.employee_id, p.period_id, p.period_no, p.period_state, p.source,
              DATE_FORMAT(p.joined_on, '%Y-%m-%d') AS joined_on,
              DATE_FORMAT(p.ended_on, '%Y-%m-%d')  AS ended_on,
              CASE
                WHEN p.joined_on IS NULL AND p.period_state = 'closed' AND p.ended_on IS NULL
                  THEN 'missing_joining_and_end_date'
                WHEN p.joined_on IS NULL THEN 'missing_joining_date'
                WHEN p.period_state = 'closed' AND p.ended_on IS NULL THEN 'missing_end_date'
                ELSE 'other'
              END AS warning_type
         FROM employee_employment_period p
         ${scoped ? "JOIN new_employee ne ON ne.employee_id = p.employee_id" : ""}
        WHERE p.needs_review = 1${scoped ? " AND ne.store_id IN (?)" : ""}
        ORDER BY p.employee_id, p.period_no
        LIMIT ? OFFSET ?`,
      scoped
        ? [storeIds, Number(limit), Number(offset)]
        : [Number(limit), Number(offset)]
    );
  }

  /**
   * The total behind the review list, scoped the SAME way as the list itself.
   *
   * A count is a disclosure. Leaving this company-wide while the rows beside
   * it were narrowed would tell a branch manager exactly how many employees
   * with employment-period problems exist outside their branch - a smaller
   * leak than the rows, and still one.
   */
  async countReviewList(storeIds = null) {
    if (storeIds !== null && storeIds !== undefined && (!Array.isArray(storeIds) || storeIds.length === 0)) {
      return 0;
    }
    const scoped = Array.isArray(storeIds) && storeIds.length > 0;
    const rows = await this._read(
      "COUNT-REVIEW-LIST",
      `SELECT COUNT(*) AS total
         FROM employee_employment_period p
         ${scoped ? "JOIN new_employee ne ON ne.employee_id = p.employee_id" : ""}
        WHERE p.needs_review = 1${scoped ? " AND ne.store_id IN (?)" : ""}`,
      scoped ? [storeIds] : []
    );
    return rows && rows[0] ? Number(rows[0].total) : 0;
  }

  _read(code, sql, params) {
    return new Promise((resolve, reject) => {
      this.db.query(sql, params, (err, rows) => {
        if (err) {
          this._log(code, err);
          reject(err);
          return;
        }
        resolve(rows || []);
      });
    });
  }
}

module.exports = (db) => new EmployeeMasterRepository(db);
module.exports.EmployeeMasterRepository = EmployeeMasterRepository;
module.exports.EDITABLE_FIELDS = EDITABLE_FIELDS;
module.exports.SECURITY_RELEVANT_FIELDS = SECURITY_RELEVANT_FIELDS;
module.exports.LIFECYCLE_CONTROLLED_FIELDS = LIFECYCLE_CONTROLLED_FIELDS;
module.exports.STATUS = STATUS;
