const logger = require("../utils/logger");
const { JOB_REASON, MAPPING_RELEVANT_FIELDS } = require("../constants/telegram_membership_claim");
const masterRepo = require("../repository/employee_master");
const {
  normaliseContact,
  normaliseDob,
  searchableNameTokens,
  rankCandidates,
} = require("../utils/duplicate_person");

const { effectiveFromNotBeforeCutover } = require("../constants/attendance_v2");
const personalDetails = require("../utils/personal_details");
const {
  normaliseClassificationFields,
} = require("../utils/employment_classification");
const { parseExtraBreakHours } = require("../utils/employee_extra_break");
const { parseBusFarePerDay } = require("../utils/employee_bus_fare");
const { istToday } = require("../utils/istDate");
const {
  checkJoiningDateWindow,
  joiningDateChanged,
  strictIsoDate,
  correctionReason,
  JOINING_DATE_ERROR,
} = require("../utils/joining_date_window");
const { EDITABLE_FIELDS, SECURITY_RELEVANT_FIELDS, LIFECYCLE_CONTROLLED_FIELDS, STATUS } = masterRepo;

/**
 * EXTRA BREAK HOURS, CHECKED ONCE FOR CREATE AND EDIT ALIKE.
 *
 * Returns the fields to merge, and nothing at all when the body does not
 * mention the column - saving Personal Details must not write an attendance
 * setting the form never showed. A blank stores NULL, which is "no extra
 * break" and is what every existing employee already carries.
 */
function normaliseExtraBreakHours(fields) {
  if (!fields || fields.extra_break_hours === undefined) return {};
  const parsed = parseExtraBreakHours(fields.extra_break_hours);
  if (!parsed.ok) throw new ValidationError(parsed.reason);
  return { extra_break_hours: parsed.value };
}

/** BUS FARE PER PRESENT DAY: the same terms as extra break hours. */
function normaliseBusFarePerDay(fields) {
  if (!fields || fields.bus_fare_per_day === undefined) return {};
  const parsed = parseBusFarePerDay(fields.bus_fare_per_day);
  if (!parsed.ok) throw new ValidationError(parsed.reason);
  return { bus_fare_per_day: parsed.value };
}

/**
 * Stage 0C / C2 — HR owns the employee lifecycle locally.
 *
 * Four actions: create, edit, resign, rejoin. Between them they produce
 *
 *   join -> resign -> rejoin -> resign -> rejoin
 *
 * as periods 1, 2, 3 under one permanent `employee_id`.
 *
 * C1c IS THE ONLY LIFECYCLE ENGINE. Not one rule about periods is restated
 * here. Each action changes `new_employee` and then calls
 * `employeeLifecycleUsecase.reconcileEmployee(id, { tx })` on its own
 * transaction; the reconciler reads the master exactly as it would after a
 * sync and decides what the periods should be. If C1c's rules change, these
 * actions change with them, because they never had a copy.
 *
 * ONE LOGICAL OPERATION. The master change, the period change, the lifecycle
 * event, the supporting resignation row and the session cutoff all run inside
 * one transaction on one connection. There is no window in which an employee
 * is marked inactive but their period is still open.
 *
 * NO DATE IS EVER INVENTED. Every action takes its effective date from the
 * caller. `today`, `created_at` and `updated_at` are not read.
 */

/** Actions the reconciler may legitimately take for each HR action. */
const EXPECTED = {
  create: ["open_initial"],
  resign: ["close"],
  rejoin: ["open_rejoin"],
};

const { decideRehire } = require("../utils/rehire_gate");

/** Active, latest period closed, and `joinedOn` falls after that period's known end. */
function isUnrecordedRejoin(employee, latest, joinedOn) {
  if (Number(employee.status) !== STATUS.ACTIVE || !latest || latest.period_state !== "closed") return false;
  const ended = dateOnly(latest.ended_on);
  return ended !== null && joinedOn !== null && joinedOn > ended;
}

class ValidationError extends Error {
  constructor(message, code = 422) {
    super(message);
    this.name = "ValidationError";
    this.httpCode = code;
  }
}
class ConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConflictError";
    this.httpCode = 409;
  }
}
class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = "NotFoundError";
    this.httpCode = 404;
  }
}

/**
 * An effective date, as YYYY-MM-DD. Deliberately strict: HR actions supply a
 * date explicitly, so there is no reason to accept the loose historical
 * formats that `new_employee.date_of_joining` carries, and every reason not
 * to guess at an ambiguous one.
 */
function effectiveDate(value, label) {
  if (value === undefined || value === null || String(value).trim() === "") {
    throw new ValidationError(`${label} is required`);
  }
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new ValidationError(`${label} must be an exact calendar date as YYYY-MM-DD, not '${text}'`);
  }
  const d = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== text) {
    throw new ValidationError(`${label} '${text}' is not a real calendar date`);
  }
  return text;
}

/** Today in UTC, used only to reject a future date - never as a date itself. */
const todayUtc = () => new Date().toISOString().slice(0, 10);

/** What each pending kind is called on screen, in the order it is listed. */
const RESIGN_BLOCKER_LABELS = Object.freeze({
  REGULARIZATION: "attendance regularisation",
  REGULARIZATION_WITH_OT: "regularisation with OT",
  OT: "OT approval",
  SHIFT_CHANGE: "shift change",
  PERMISSION: "permission",
  SALARY: "salary revision",
});

/**
 * "Employee 2308 cannot be resigned while requests are pending: 2 attendance
 * regularisation (2026-10-12 to 2026-10-14), 1 salary revision (2026-11-01).
 * Approve, reject or cancel them first."
 */
function resignBlockedMessage(employeeId, blockers) {
  const order = Object.keys(RESIGN_BLOCKER_LABELS);
  const parts = [...blockers]
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
    .map((b) => {
      const label = RESIGN_BLOCKER_LABELS[b.kind] || String(b.kind).toLowerCase();
      const dates =
        b.first_date && b.last_date && b.first_date !== b.last_date
          ? ` (${b.first_date} to ${b.last_date})`
          : b.first_date
            ? ` (${b.first_date})`
            : "";
      return `${Number(b.n)} ${label}${dates}`;
    });
  return (
    `Employee ${employeeId} cannot be resigned while requests are pending: ${parts.join(", ")}. ` +
    `Approve, reject or cancel them first.`
  );
}

/**
 * "Employee 2308 cannot be resigned while attendance is not regularised: 2 days
 * with a missing punch (2026-11-03, 2026-11-10). Raise a regularisation for
 * each and get it approved first."
 */
function unregularisedMessage(employeeId, dates) {
  const shown = dates.slice(0, 10).join(", ") + (dates.length > 10 ? `, and ${dates.length - 10} more` : "");
  return (
    `Employee ${employeeId} cannot be resigned while attendance is not regularised: ` +
    `${dates.length} ${dates.length === 1 ? "day" : "days"} with a missing punch (${shown}). ` +
    `Raise a regularisation for each and get it approved first.`
  );
}

/**
 * C2 has no scheduler. A transition dated in the future would either have to
 * be applied now - which would be a lie - or held somewhere until it came
 * due, which is machinery this system does not have. It is refused, clearly.
 */
function rejectFutureDate(date, label) {
  if (date > todayUtc()) {
    throw new ValidationError(
      `${label} '${date}' is in the future. C2 applies a transition immediately and has no ` +
        `scheduler, so a future-dated change cannot be recorded honestly. Submit it on or after the day it takes effect.`
    );
  }
}

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const monthLabel = (year, month) => `${MONTH_NAMES[month - 1]} ${year}`;

/**
 * A joining date being RECORDED - at create, rejoin, or a correction that
 * actually changes it - must fall within 30 days either side of today's IST
 * business date. See `utils/joining_date_window.js` for why, and for why a
 * date already stored is never judged by it.
 */
/** Where a joining-date correction came from, as recorded on its audit. */
const JOINING_DATE_SOURCE = Object.freeze({
  ACTION: "joining_date_action",
  BULK_UPDATE: "bulk_update",
});

function rejectOutsideJoiningWindow(date, today) {
  const refusal = checkJoiningDateWindow(date, today);
  if (refusal) throw new ValidationError(refusal.message);
}

const dateOnly = (value) => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  const t = String(value).trim();
  return /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : null;
};

class EmployeeMasterUsecase {
  /**
   * `lifecycleUsecase` is C1c. `lifecycleRepo` is C1c's repository, used for
   * exactly two things this layer cannot do without duplicating it: reading
   * the newest period to validate a date against, and filling a previously
   * unknown end date through C1c's own NULL-only path.
   */
  constructor(employeeMasterRepo, lifecycleUsecase, lifecycleRepo, aadhaarUsecase, workShiftLookup) {
    /**
     * Optional: called with the new employee_id AFTER a create has committed.
     * Best-effort and never awaited by the caller's response - a failure is
     * logged and the create still succeeded. server.js wires the attendance
     * re-match here so punches stored under a code nobody knew yet attach
     * themselves the moment the employee exists.
     */
    this.onEmployeeCreated = null;
    /**
     * OPTIONAL: `(employeeId, lastWorkingDate) => Promise<string[]>`, the
     * missing-attendance days nobody has regularised (see
     * `usecase/resign_missing_attendance.js`). server.js wires it; while it
     * is null nothing is checked.
     */
    this.unregularisedDays = null;
    /**
     * Phase 3C, OPTIONAL. Given a queue repository, every employee change
     * that can move somebody between Telegram groups enqueues a
     * reconciliation job INSIDE THE SAME TRANSACTION as the change itself.
     *
     * That is the whole design in one sentence: a resignation that committed
     * always has its Telegram cleanup queued, and a resignation that rolled
     * back never queued anything. The alternative - commit, then enqueue -
     * loses the job whenever the process dies in the gap, and the employee
     * keeps their group access with nothing recording that they should not.
     *
     * NO TELEGRAM CALL HAPPENS HERE. The queue row is a local write; the
     * network work is the worker's, afterwards, on its own schedule. Without
     * this wired, every path behaves exactly as it did before Phase 3C.
     */
    this.membershipQueue = null;
    /**
     * F&F / REHIRE, OPTIONAL. `{ rehireForExitTx, recordRehireExceptionTx }`
     * (repository/employee_exit.js). With it, a rejoin from an exit assessed
     * NO or CONDITIONAL needs `approve_rehire_exception` and a reason - see
     * `utils/rehire_gate.js`. Without it, rejoin behaves exactly as before.
     */
    this.rehireGate = null;
    this.repo = employeeMasterRepo;
    // M1. Answers `getActiveWorkShift(id)` - the employee work shift
    // repository - so a create can refuse an unknown or inactive initial
    // shift the same way Employee Shift Assignment does. Optional: without
    // it, a create that names a shift is refused rather than trusted.
    this.workShifts = workShiftLookup || null;
    this.lifecycle = lifecycleUsecase;
    this.lifecycleRepo = lifecycleRepo;
    // Optional: a deployment with no Aadhaar keys configured still creates
    // employees, it just cannot attach an identity.
    this.aadhaar = aadhaarUsecase || null;
    /**
     * Today's IST business date, for the joining-date entry window. A
     * property so a test can pin the day; it is never read from a request.
     */
    this.today = () => istToday();
  }

  _log(level, code, description, ref = {}) {
    logger.Log({
      level,
      component: "USECASE.EMPLOYEE_MASTER",
      code: `USECASE.EMPLOYEE_MASTER.${code}`,
      description,
      category: "",
      ref,
    });
  }

  /**
   * Runs the reconciler on the caller's transaction and insists it did what
   * the action implies. A create that produced anything but a new open period
   * is a bug, and the transaction is rolled back rather than committed half
   * right.
   */
  async _reconcile(tx, employeeId, action, actorEmployeeId) {
    const outcome = await this.lifecycle.reconcileEmployee(employeeId, { tx, actorEmployeeId });
    const allowed = EXPECTED[action];
    if (allowed && !allowed.includes(outcome.action)) {
      throw new ConflictError(
        `lifecycle reconciliation did not perform the expected '${allowed.join("/")}' for employee ` +
          `${employeeId}; it reported '${outcome.action}'. Nothing has been committed.`
      );
    }
    return outcome;
  }

  /** Stage 0A revocation, inside the transaction, when C1c says one is owed. */
  /**
   * ENQUEUE PHASE 3C RECONCILIATION, in the caller's transaction.
   *
   * Deliberately NOT best-effort: if the queue write fails the whole
   * business change fails with it, because a change that silently loses its
   * cleanup is worse than one that did not happen. It is skipped entirely
   * when nothing is wired, which is how this stays inert until Phase 3C is
   * switched on.
   */
  async _enqueueMembership(tx, employeeId, reason, actorEmployeeId = null) {
    if (!this.membershipQueue) return;
    await this.membershipQueue.enqueueEmployee(
      employeeId,
      reason,
      { enqueuedBy: actorEmployeeId },
      { tx }
    );
  }

  async _revokeIfOwed(tx, outcome) {
    if (outcome && outcome.revocationOwedFor) {
      await this.repo.bumpTokenValidFrom(tx, outcome.revocationOwedFor);
      return true;
    }
    return false;
  }

  /* ==================================================================== */
  /*  create                                                              */
  /* ==================================================================== */
  /**
   * A new local hire. The joining date is REQUIRED: the 425 historical rows
   * with no joining date are grandfathered data, not a precedent, and an
   * employee created from here on must be dateable.
   *
   * A login is NOT created. Stage 0A keeps account provisioning separate and
   * secure; C2 does not generate a credential as a side effect of an HR
   * record existing.
   */
  async createEmployee(input, { actorEmployeeId = null } = {}) {
    const joinedOn = effectiveDate(input.date_of_joining, "date_of_joining");
    rejectOutsideJoiningWindow(joinedOn, this.today());

    const fields = { ...input };
    // A key present with no value is not a value. The route's schema strips
    // these, but a direct caller - the rehearsal, a script - may pass
    // `employee_name: undefined` meaning "take it from the Aadhaar", and that
    // must not become an INSERT of NULL into a NOT NULL column.
    for (const k of Object.keys(fields)) if (fields[k] === undefined) delete fields[k];
    for (const f of LIFECYCLE_CONTROLLED_FIELDS) delete fields[f];
    // EMPLOYMENT TYPE AND GRADE ARE CHECKED BEFORE ANYTHING IS WRITTEN, and
    // by the same module the edit path uses, so the two cannot diverge. An
    // unsupported value is a 422 here rather than a truncated ENUM in the
    // column; a blank one is `null`, which is "not recorded" and is exactly
    // what every existing employee already carries.
    Object.assign(fields, normaliseClassificationFields(fields));
    Object.assign(fields, normaliseExtraBreakHours(fields));
    // The lifecycle owns these two, and sets them to exactly this.
    fields.date_of_joining = joinedOn;
    fields.status = STATUS.ACTIVE;
    fields.resignation_date = null;

    // M1. The initial shift is the NEW master's id, checked before anything
    // is written. `null` means "not chosen" and is not stored as a value.
    if (fields.default_work_shift_id === null) delete fields.default_work_shift_id;
    if (fields.default_work_shift_id !== undefined) {
      await this._requireActiveWorkShift(fields.default_work_shift_id);
    }

    const verificationId = input.aadhaar_verification_id;
    if (verificationId !== undefined && verificationId !== null && !this.aadhaar) {
      throw new ValidationError("Aadhaar verification is not configured on this server");
    }
    delete fields.aadhaar_verification_id;

    const created = await this.repo.withTransaction(async (tx) => {
      // The verified demographics are read BEFORE the insert and fill only the
      // fields HR left blank. `employee_name` is NOT NULL, so filling it after
      // the insert would be too late; and the allowlist is the Aadhaar layer's
      // own, so a provider payload still cannot reach a designation, a store,
      // a salary or a status.
      let prefilled = [];
      if (verificationId !== undefined && verificationId !== null) {
        const preview = await this.aadhaar.previewDemographics(verificationId);
        for (const [key, value] of Object.entries(preview)) {
          const supplied = fields[key] !== undefined && fields[key] !== null && String(fields[key]).trim() !== "";
          if (!supplied) {
            fields[key] = value;
            prefilled.push(key);
          }
        }
      }

      // PERSONAL DETAILS ARE MANDATORY WHEN THE SECTION IS CREATED, and
      // this is that moment - Add Employee's Personal stage is collected
      // here. Checked AFTER the Aadhaar pre-fill above, because a name, a
      // date of birth or an address the verification supplied is filled in
      // as far as this rule is concerned; checking first would demand that
      // HR retype what the Aadhaar already said.
      const missing = personalDetails.missingPersonalDetails(fields);
      if (missing.length) {
        throw new ValidationError(personalDetails.missingMessage(missing));
      }

      const employeeId = await this.repo.createEmployee(tx, fields);

      // A0 HISTORY, IN THE SAME TRANSACTION. Writing `default_work_shift_id`
      // without appending the dated row leaves an employee who reads as
      // ASSIGNED on the Shift Assignment screen and resolves to
      // NO_SHIFT_FOR_DATE on every date in the Attendance Dashboard, in the
      // punch audit and in payroll - because those resolve a date against
      // the history and deliberately do not fall back to the live column.
      //
      // The row is dated to the joining date, or to the v2 cutover when the
      // employee joined before v2 existed: no history is invented earlier
      // than the cutover, and a cutover-dated row for an October joiner
      // would assert they were on this shift in September.
      if (fields.default_work_shift_id !== undefined && fields.default_work_shift_id !== null) {
        await this.repo.appendShiftAssignment(tx, {
          employee_id: employeeId,
          work_shift_id: Number(fields.default_work_shift_id),
          effective_from: effectiveFromNotBeforeCutover(joinedOn),
          source: "ASSIGNMENT",
          note: "Initial work shift chosen on Add Employee",
          created_by: actorEmployeeId,
        });
      }

      // The Aadhaar identity is written INSIDE this transaction, so an
      // employee cannot exist with a half-attached identity, and a duplicate
      // caught under the unique fingerprint rolls the whole create back
      // rather than leaving a stray employee behind.
      let aadhaar = null;
      if (verificationId !== undefined && verificationId !== null) {
        const attached = await this.aadhaar.attachToEmployee(tx, verificationId, employeeId, {
          actorEmployeeId,
        });
        // Anything the pre-fill above did not already apply - a field the
        // locked row turns out to carry that the preview did not - is applied
        // here, through the same allowlist.
        const demographic = attached.demographic_fields || {};
        const applicable = Object.keys(demographic).filter(
          (k) => !prefilled.includes(k) && (fields[k] === undefined || fields[k] === null || String(fields[k]).trim() === "")
        );
        if (applicable.length) {
          await this.repo.updateEmployee(
            tx,
            employeeId,
            Object.fromEntries(applicable.map((k) => [k, demographic[k]]))
          );
        }
        // VERIFIED BY THE QR: UIDAI's own date of birth, gender, address and
        // father's name REPLACE whatever was typed.
        const authoritative = attached.authoritative_fields || {};
        const replaced = Object.keys(authoritative).filter((k) => String(fields[k] ?? "") !== String(authoritative[k]));
        if (replaced.length) {
          await this.repo.updateEmployee(tx, employeeId, Object.fromEntries(replaced.map((k) => [k, authoritative[k]])));
        }
        aadhaar = {
          aadhaar_last4: attached.aadhaar_last4,
          verified_at: attached.verified_at,
          verification_id: verificationId,
          demographic_fields_applied: [...new Set([...prefilled, ...applicable, ...replaced])],
        };
      }

      const outcome = await this._reconcile(tx, employeeId, "create", actorEmployeeId);
      const periods = await this.lifecycleRepo.getLatestPeriod(tx, employeeId);
      await this._enqueueMembership(tx, employeeId, JOB_REASON.EMPLOYEE_CREATED, actorEmployeeId);

      this._log(logger.LEVEL.INFO, "CREATE", `employee ${employeeId} created, period 1 opened`, {
        employeeId,
        actorEmployeeId,
      });
      return {
        code: 200,
        employee_id: employeeId,
        lifecycle_action: outcome.action,
        period: periods ? { period_no: periods.period_no, period_state: periods.period_state } : null,
        aadhaar,
        // "Skip for now" is not an error state and not a separate code path -
        // it is simply this employee having no Aadhaar yet. Nothing was
        // written to say so.
        aadhaar_status: aadhaar ? "VERIFIED" : "PENDING",
      };
    });
    if (typeof this.onEmployeeCreated === "function") {
      Promise.resolve()
        .then(() => this.onEmployeeCreated(created.employee_id))
        .catch((err) => this._log(logger.LEVEL.ERROR, "AFTER-CREATE", `after-create hook failed for employee ${created.employee_id}: ${err && err.message}`, { employeeId: created.employee_id }));
    }
    return created;
  }

  /* ==================================================================== */
  /*  attendance required                                                 */
  /* ==================================================================== */
  /**
   * Whether biometric attendance is expected of this employee.
   *
   * WHAT `false` MEANS, AND WHAT IT DOES NOT. An exempt employee is ACTIVE,
   * payroll-eligible and paid. The only thing that changes is that the
   * absence of a biometric punch stops being evidence of anything: no shift
   * is required for attendance purposes, no missing-punch exception is
   * raised, no missing-minute deduction is taken, and they do not appear in
   * the review queue or the attention counts for want of a punch. It is not
   * a resignation, not an inactive status and not a salary stop, and nothing
   * in this method touches `status`, `resignation_date` or any salary row.
   *
   * ADMINISTRATORS ONLY, and the check is on the route
   * (`middlewares/admin_only.js`) rather than in a permission key, because a
   * key is grantable and the requirement is that HR and Store Managers
   * cannot hold it. This usecase is not reachable from any other path: the
   * field is off `EDITABLE_FIELDS`, so the generic edit refuses it by name,
   * and the legacy `/employee/updatedata` schema does not list it either.
   */
  async getAttendanceRequired(employeeId) {
    const id = Number(employeeId);
    if (!Number.isInteger(id) || id <= 0) throw new ValidationError("employee_id must be a positive integer");
    const row = await this.repo.getAttendanceRequired(id);
    if (!row) throw new NotFoundError(`employee ${id} does not exist`);
    return { code: 200, ...row };
  }

  async setAttendanceRequired(employeeId, required, { actorEmployeeId = null } = {}) {
    const id = Number(employeeId);
    if (!Number.isInteger(id) || id <= 0) throw new ValidationError("employee_id must be a positive integer");
    if (typeof required !== "boolean") {
      throw new ValidationError("attendance_required must be true or false");
    }

    return this.repo.withTransaction(async (tx) => {
      const before = await this.repo.lockEmployee(tx, id);
      if (!before) throw new NotFoundError(`employee ${id} does not exist`);

      const result = await this.repo.setAttendanceRequired(tx, id, required);

      this._log(
        logger.LEVEL.INFO,
        "ATTENDANCE-REQUIRED",
        `employee ${id}: attendance_required set to ${required ? 1 : 0}`,
        { employeeId: id, actorEmployeeId, attendance_required: required }
      );

      return {
        code: 200,
        employee_id: id,
        attendance_required: required,
        changed: result.changed > 0,
      };
    });
  }

  /* ================================================================== */
  /*  payroll eligible (Salary Not Applicable)                          */
  /* ================================================================== */
  /**
   * Whether this employee is paid through DnDS payroll.
   *
   * WHAT `false` MEANS, AND WHAT IT DOES NOT. Salary Not Applicable: the
   * employee is left out of the payroll population for every month not yet
   * initialized - not listed, counted, initialized, calculated, paid or
   * reported by payroll (`repository/payrun.js#listPopulation`). It is not a
   * resignation, not an inactive status and not an attendance switch: nothing
   * here touches `status`, `resignation_date`, `attendance_required`, any
   * salary row or any existing payrun.
   *
   * ADMINISTRATORS ONLY, on the route (`middlewares/admin_only.js`), exactly
   * like Attendance Required - it decides whether somebody is paid. The field
   * is off `EDITABLE_FIELDS`, so the generic edit refuses it by name.
   */
  async getPayrollEligible(employeeId) {
    const id = Number(employeeId);
    if (!Number.isInteger(id) || id <= 0) throw new ValidationError("employee_id must be a positive integer");
    const row = await this.repo.getPayrollEligible(id);
    if (!row) throw new NotFoundError(`employee ${id} does not exist`);
    const [history, initializedMonths] = await Promise.all([
      this.repo.listPayrollEligibleAudit(id),
      this.repo.listInitializedPayrollMonths(id),
    ]);
    return { code: 200, ...row, history, initialized_months: initializedMonths };
  }

  /**
   * THE AUDIT. Every real change writes one append-only
   * `employee_payroll_eligible_audit` row - employee, old value, new value,
   * acting employee and user, time - in the SAME transaction as the update,
   * so a change cannot exist without its record. Setting it to the value it
   * already holds is a no-op and writes nothing.
   */
  async setPayrollEligible(employeeId, eligible, { actorEmployeeId = null, actorUserId = null } = {}) {
    const id = Number(employeeId);
    if (!Number.isInteger(id) || id <= 0) throw new ValidationError("employee_id must be a positive integer");
    if (typeof eligible !== "boolean") {
      throw new ValidationError("payroll_eligible must be true or false");
    }

    return this.repo.withTransaction(async (tx) => {
      const before = await this.repo.lockEmployee(tx, id);
      if (!before) throw new NotFoundError(`employee ${id} does not exist`);

      const previous = await this.repo.readPayrollEligibleForUpdate(tx, id);
      const result = await this.repo.setPayrollEligible(tx, id, eligible);
      if (previous !== null && previous !== eligible) {
        await this.repo.insertPayrollEligibleAudit(tx, {
          employeeId: id,
          oldValue: previous,
          newValue: eligible,
          changedBy: actorEmployeeId,
          changedByUserId: actorUserId,
        });
      }

      this._log(
        logger.LEVEL.INFO,
        "PAYROLL-ELIGIBLE",
        `employee ${id}: payroll_eligible ${previous === null ? "?" : previous ? 1 : 0} -> ${eligible ? 1 : 0}`,
        { employeeId: id, actorEmployeeId, actorUserId, payroll_eligible: eligible }
      );

      return {
        code: 200,
        employee_id: id,
        payroll_eligible: eligible,
        previous_value: previous,
        changed: result.changed > 0,
      };
    });
  }

  /* ---------------------------------------------------- location scope -- */

  /**
   * ALL LOCATIONS / ROAMING - an employee whose duty is not tied to one outlet.
   *
   * WHAT IT CHANGES, AND ONLY THIS. Such an employee is not counted into any
   * single outlet's Expected Now or Gap on the Attendance & Staffing
   * dashboard, and a punch at any outlet is ordinary rather than
   * "recorded IN elsewhere - verification needed". They remain an active
   * employee: still rostered on a shift, still expected to punch, still in
   * attendance, in the Missing Attendance Report and in payroll, and still
   * owned by the branch in `store_id` so their own manager still sees them.
   *
   * IT IS A PER-EMPLOYEE FACT, NEVER A DESIGNATION RULE. No job title is
   * named here or in any code that reads the column: a designation one person
   * holds today three people hold next year, two of whom sit in one building,
   * and a rule nobody can see is a rule nobody can correct without a deploy.
   *
   * ADMINISTRATORS ONLY, and the check is on the route
   * (`middlewares/admin_only.js`) rather than in a permission key, because a
   * key is grantable and the requirement is that HR and Store Managers cannot
   * hold it - the same reasoning `attendance_required` records. This usecase
   * is not reachable from any other path: the field is off `EDITABLE_FIELDS`,
   * so the generic edit refuses it by name, and the legacy
   * `/employee/updatedata` schema does not list it either.
   */
  async getWorksAllLocations(employeeId) {
    const id = Number(employeeId);
    if (!Number.isInteger(id) || id <= 0) throw new ValidationError("employee_id must be a positive integer");
    const row = await this.repo.getWorksAllLocations(id);
    if (!row) throw new NotFoundError(`employee ${id} does not exist`);
    return { code: 200, ...row };
  }

  async setWorksAllLocations(employeeId, roaming, { actorEmployeeId = null } = {}) {
    const id = Number(employeeId);
    if (!Number.isInteger(id) || id <= 0) throw new ValidationError("employee_id must be a positive integer");
    if (typeof roaming !== "boolean") {
      throw new ValidationError("works_all_locations must be true or false");
    }

    return this.repo.withTransaction(async (tx) => {
      const before = await this.repo.lockEmployee(tx, id);
      if (!before) throw new NotFoundError(`employee ${id} does not exist`);

      const result = await this.repo.setWorksAllLocations(tx, id, roaming);

      this._log(
        logger.LEVEL.INFO,
        "WORKS-ALL-LOCATIONS",
        `employee ${id}: works_all_locations set to ${roaming ? 1 : 0}`,
        { employeeId: id, actorEmployeeId, works_all_locations: roaming }
      );

      return {
        code: 200,
        employee_id: id,
        works_all_locations: roaming,
        changed: result.changed > 0,
      };
    });
  }

  /* ==================================================================== */
  /*  edit                                                                */
  /* ==================================================================== */
  /**
   * Ordinary HR fields only. `employee_id`, `status` and the lifecycle dates
   * are rejected by name rather than silently dropped, so a caller that tries
   * to resign somebody through the edit form is told to use the right action.
   *
   * Changing designation or store changes what an existing token may do - the
   * auth middleware reads both from the session, and the permission cache is
   * keyed on designation - so those edits revoke the employee's sessions
   * through the Stage 0A cutoff.
   */
  /** Refuses a `default_work_shift_id` that is not an active work shift. */
  async _requireActiveWorkShift(workShiftId) {
    const id = Number(workShiftId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError("default_work_shift_id must be a work shift id");
    }
    if (!this.workShifts || typeof this.workShifts.getActiveWorkShift !== "function") {
      throw new ValidationError("Work shift assignment is not configured on this server");
    }
    const shift = await this.workShifts.getActiveWorkShift(id);
    if (!shift) throw new ValidationError(`work shift ${id} does not exist`, 404);
    if (!Number(shift.active)) {
      throw new ValidationError("That work shift is inactive and cannot be assigned");
    }
    return shift;
  }

  /**
   * M1. Stage 4 of onboarding: the education columns, written by the same
   * `employee_create` holder who just created the employee. Restricted to
   * the three education fields here as well as at the route, so a direct
   * caller cannot reach the ordinary editor through the onboarding key.
   */
  async saveOnboardingEducation(employeeId, input, { actorEmployeeId = null } = {}) {
    const patch = {};
    for (const f of ["qualification", "additional_course", "previous_experience"]) {
      if (input && input[f] !== undefined) patch[f] = input[f] === null ? "" : String(input[f]);
    }
    if (Object.keys(patch).length === 0) throw new ValidationError("nothing to change");
    return this.editEmployee(employeeId, patch, { actorEmployeeId });
  }

  async editEmployee(employeeId, patch, { actorEmployeeId = null } = {}) {
    /*
     * AN UNCHANGED JOINING DATE RIDING ALONG IS NOT AN EDIT OF IT. A form that
     * resends the whole record - including a 2015 joining date nobody touched
     * - must save the phone number it was opened to change. The submitted
     * date is set aside here and compared with the stored one under the row
     * lock below: unchanged, it is dropped; changed, it is refused, because
     * this path never writes it (see the message below).
     */
    let submittedJoining;
    if (patch && Object.prototype.hasOwnProperty.call(patch, "date_of_joining")) {
      submittedJoining = patch.date_of_joining;
      patch = { ...patch };
      delete patch.date_of_joining;
    }
    const offered = Object.keys(patch || {});
    const forbidden = offered.filter((k) => LIFECYCLE_CONTROLLED_FIELDS.includes(k));
    if (forbidden.length) {
      throw new ValidationError(
        `${forbidden.join(", ")} cannot be changed here. employee_id is permanent; status and ` +
          `resignation_date are set by the create, resign and rejoin actions; a wrongly recorded ` +
          `date_of_joining is corrected through the joining-date action.`
      );
    }
    const unknown = offered.filter((k) => !EDITABLE_FIELDS.includes(k));
    if (unknown.length) throw new ValidationError(`not an editable employee field: ${unknown.join(", ")}`);
    if (offered.length === 0 && submittedJoining === undefined) throw new ValidationError("nothing to change");

    // The same check the create does, from the same module. Clearing either
    // field is allowed and stores NULL - "not recorded" is a state HR may
    // return an employee to, not an error.
    patch = normaliseClassificationFields(patch);
    // Same check, same module, on the same terms: a blank clears the field
    // and a value out of range is a 422 before anything is written.
    patch = { ...patch, ...normaliseExtraBreakHours(patch), ...normaliseBusFarePerDay(patch) };

    return this.repo.withTransaction(async (tx) => {
      const before = await this.repo.lockEmployee(tx, employeeId);
      if (!before) throw new NotFoundError(`employee ${employeeId} does not exist`);

      if (submittedJoining !== undefined && joiningDateChanged(submittedJoining, before.date_of_joining)) {
        // A real date outside the entry window gets the window's own message,
        // which is the useful one; anything else gets the pointer below. The
        // date is never written here either way.
        if (strictIsoDate(submittedJoining)) rejectOutsideJoiningWindow(submittedJoining, this.today());
        throw new ValidationError(
          "date_of_joining cannot be changed here. A wrongly recorded date_of_joining is " +
            "corrected through the joining-date action."
        );
      }
      if (Object.keys(patch).length === 0) throw new ValidationError("nothing to change");

      // PERSONAL DETAILS ARE MANDATORY WHEN THE SECTION IS SAVED - and only
      // then. A patch that names none of those fields (an Employment edit,
      // the onboarding Education step) is not a Personal Details save and is
      // not judged as one, which is what keeps a 2013 employee with no date
      // of birth on file editable everywhere else. The check is on the
      // MERGED row rather than on the patch, so saving one field does not
      // require the other nine to be resent - and so clearing a mandatory
      // field is refused rather than silently ignored.
      if (personalDetails.isPersonalDetailsWrite(patch)) {
        const missing = personalDetails.missingPersonalDetails(
          personalDetails.mergeForValidation(before, patch)
        );
        if (missing.length) {
          throw new ValidationError(personalDetails.missingMessage(missing));
        }
      }

      // NULL AND BLANK ARE THE SAME ABSENCE, and comparing them with
      // `String()` alone is not: `String(null)` is "null" and `String("")`
      // is "", so resending an unchanged empty designation or branch read as
      // a change - and a security-relevant "change" revokes every session on
      // that employee_id. An editor that resends the fields it was given is
      // the normal case, so that misread turned routine saves into
      // revocations. Two real values still compare exactly as before.
      const changedFrom = (k) => String(patch[k] ?? "") !== String(before[k] ?? "");

      const securityRelevant = offered.filter((k) => SECURITY_RELEVANT_FIELDS.includes(k) && changedFrom(k));

      const changed = await this.repo.updateEmployee(tx, employeeId, patch);

      let sessionsRevoked = false;
      if (securityRelevant.length > 0) {
        await this.repo.bumpTokenValidFrom(tx, employeeId);
        sessionsRevoked = true;
        this._log(
          logger.LEVEL.INFO,
          "EDIT-REVOKED",
          `employee ${employeeId}: ${securityRelevant.join(", ")} changed, sessions revoked`,
          { employeeId, securityRelevant }
        );
      }

      // TELEGRAM GROUPS FOLLOW BRANCH, DEPARTMENT AND DESIGNATION, so an edit
      // that moves one of those can change which groups this person belongs
      // in - and an edit that changes a phone number cannot. Enqueuing on
      // the second would queue reconciliation for every routine edit in the
      // company, so the comparison is against the row we locked, by value.
      // Deliberately the EXACT comparison, not `changedFrom`. A spurious
      // reconciliation job is a no-op the worker resolves; a spurious
      // revocation logs a machine out. Only the second one needed fixing,
      // and widening the first would change Telegram queueing behaviour in
      // the same change as an authentication fix.
      const mappingRelevant = offered.filter(
        (k) => MAPPING_RELEVANT_FIELDS.includes(k) && String(patch[k]) !== String(before[k])
      );
      if (mappingRelevant.length > 0) {
        await this._enqueueMembership(tx, employeeId, JOB_REASON.EMPLOYEE_EDITED, actorEmployeeId);
      }

      // No lifecycle transition: an edit does not move anybody between
      // periods. The reconciler is not called, and must not be - calling it
      // would be asking it to react to a change it has no opinion about.
      return {
        code: 200,
        employee_id: employeeId,
        fields_changed: offered,
        rows_changed: changed,
        security_relevant: securityRelevant,
        sessions_revoked: sessionsRevoked,
      };
    });
  }

  /* ==================================================================== */
  /*  correct joining date                                                */
  /* ==================================================================== */
  /**
   * HR corrects a joining date that was typed wrongly. Behind `employee_edit`
   * at the route - the same user-based right as the rest of the employee
   * record - but deliberately NOT part of `editEmployee`: the date describes
   * the CURRENT employment period as well as the master row, so C1c moves
   * the period's date in the same transaction and records the change as a
   * `period_corrected` event with the old and new value. Nothing here opens
   * or closes a period; the reconciler is not called.
   *
   * This layer checks the date's shape, that a CHANGED date falls within the
   * joining-date entry window (30 days either side of today, IST) - or, for
   * an older date, that the caller may correct history and gave a reason -
   * and that it is not after a recorded resignation. The period-ordering rules
   * (not after the spell's own end, after the previous spell ended) belong
   * to C1c and are applied there.
   */
  async correctJoiningDate(
    employeeId,
    input,
    { actorEmployeeId = null, mayCorrectHistorically = false, source = JOINING_DATE_SOURCE.ACTION } = {}
  ) {
    const joinedOn = effectiveDate(input && input.date_of_joining, "date_of_joining");
    const today = this.today();
    // Recorded on the audit when given; REQUIRED for a historical correction.
    const reasonText =
      input && input.correction_reason !== undefined && input.correction_reason !== null
        ? String(input.correction_reason).trim()
        : "";
    let historical = false;

    return this.repo.withTransaction(async (tx) => {
      const employee = await this.repo.lockEmployee(tx, employeeId);
      if (!employee) throw new NotFoundError(`employee ${employeeId} does not exist`);

      // THE WINDOW JUDGES A CHANGE, NOT THE STORED DATE. Resubmitting the
      // master's own date (to repair a period that disagrees with it) is not
      // recording a new joining date, so an old one is not refused here.
      //
      // HISTORICAL CORRECTION - the one exception, and only to the PAST. A
      // date older than the window needs `mayCorrectHistorically` (the route
      // sets it from `employee_joining_date_historical_correction`) AND a
      // stated reason; it is then recorded, never silently, on the lifecycle
      // event below. A date later than today + 30 has no exception at all.
      if (joiningDateChanged(joinedOn, employee.date_of_joining)) {
        const refusal = checkJoiningDateWindow(joinedOn, today);
        if (refusal && refusal.code === "TOO_EARLY" && mayCorrectHistorically === true) {
          if (!correctionReason(reasonText)) throw new ValidationError(JOINING_DATE_ERROR.REASON_REQUIRED);
          historical = true;
        } else if (refusal) {
          throw new ValidationError(refusal.message);
        }
      }

      const resignedOn = dateOnly(employee.resignation_date);
      if (Number(employee.status) !== STATUS.ACTIVE && resignedOn !== null && joinedOn > resignedOn) {
        throw new ValidationError(`date_of_joining '${joinedOn}' is after the resignation date '${resignedOn}'`);
      }

      const current = await this.lifecycleRepo.getLatestPeriod(tx, employeeId);
      if (current && dateOnly(current.joined_on) === joinedOn && dateOnly(employee.date_of_joining) === joinedOn) {
        throw new ValidationError("nothing to change");
      }

      if (isUnrecordedRejoin(employee, current, joinedOn)) {
        return this._recordMissingRejoin(tx, employee, current, joinedOn, {
          actorEmployeeId,
          historical,
          reasonText,
          source,
        });
      }

      // The row is locked above, so a 0 here only means the master already
      // held this date and the period did not - which is exactly a mismatch
      // this action exists to repair.
      await this.repo.setJoiningDate(tx, employeeId, joinedOn);

      const period = await this.lifecycle.correctJoinedOn(employeeId, joinedOn, {
        tx,
        actorEmployeeId,
        // THE AUDIT. The period_corrected event already records the employee,
        // the acting employee, the time and the period's old and new
        // joined_on; this adds the master's previous date, the reason, the
        // source and whether the entry window was overridden.
        audit: {
          source,
          historical_correction: historical,
          correction_reason: reasonText || null,
          previous_date_of_joining: dateOnly(employee.date_of_joining),
          new_date_of_joining: joinedOn,
        },
      });
      // The joining date is what `employedOn` reads, so moving it can change
      // whether somebody is required to be in any group at all.
      await this._enqueueMembership(tx, employeeId, JOB_REASON.JOINING_DATE_CORRECTED, actorEmployeeId);

      this._log(
        logger.LEVEL.INFO,
        historical ? "JOINING-DATE-HISTORICAL" : "JOINING-DATE",
        `employee ${employeeId} joining date corrected ${dateOnly(employee.date_of_joining)} -> ${joinedOn}` +
          (historical ? " (historical correction)" : ""),
        { employeeId, actorEmployeeId, previousJoinedOn: period.previous_joined_on, source }
      );
      return {
        code: 200,
        employee_id: employeeId,
        period_no: period.period_no,
        previous_joined_on: period.previous_joined_on,
        joined_on: joinedOn,
        needs_review: period.needs_review,
        historical_correction: historical,
      };
    });
  }

  /**
   * AN UNRECORDED REJOIN: active on the master, latest period closed. The old
   * status endpoint brought people back this way without `rejoinEmployee`;
   * Rejoin refuses them (already active) and Resign has nothing to close.
   * A joining date later than that period's end is their rejoin date, so C1c
   * opens the missing period from it. The closed period is not touched. The
   * rehire gate still applies: an exit assessed NO / CONDITIONAL is refused.
   */
  async _recordMissingRejoin(tx, employee, previous, joinedOn, { actorEmployeeId, historical, reasonText, source }) {
    const employeeId = employee.employee_id;
    if (this.rehireGate) {
      const assessment = await this.rehireGate.rehireForExitTx(tx, employeeId, dateOnly(previous.ended_on));
      const decision = decideRehire({ assessment, canApprove: false });
      if (!decision.allowed) {
        const err = new ConflictError(decision.message);
        err.httpCode = 403;
        err.detail = { error: decision.code, rehire_eligibility: assessment.eligibility };
        throw err;
      }
    }
    await this.repo.setJoiningDate(tx, employeeId, joinedOn);
    await this.repo.clearResignationDate(tx, employeeId);
    const outcome = await this._reconcile(tx, employeeId, "rejoin", actorEmployeeId);
    await this._revokeIfOwed(tx, outcome);
    // The same audited event a correction writes: who, why, old and new date.
    const period = await this.lifecycle.correctJoinedOn(employeeId, joinedOn, {
      tx,
      actorEmployeeId,
      audit: {
        source,
        historical_correction: historical,
        correction_reason: reasonText || null,
        previous_date_of_joining: dateOnly(employee.date_of_joining),
        new_date_of_joining: joinedOn,
      },
    });
    await this._enqueueMembership(tx, employeeId, JOB_REASON.REJOINED, actorEmployeeId);
    this._log(logger.LEVEL.INFO, "UNRECORDED-REJOIN", `employee ${employeeId} missing rejoin recorded from ${joinedOn}`, {
      employeeId,
      actorEmployeeId,
      source,
    });
    return {
      code: 200,
      employee_id: employeeId,
      period_no: period.period_no,
      previous_joined_on: null,
      joined_on: joinedOn,
      needs_review: period.needs_review,
      historical_correction: historical,
      rejoin_recorded: true,
    };
  }

  /* ==================================================================== */
  /*  resign                                                              */
  /* ==================================================================== */
  async resignEmployee(employeeId, input, { actorEmployeeId = null } = {}) {
    const endedOn = effectiveDate(input.resignation_date, "resignation_date");
    rejectFutureDate(endedOn, "resignation_date");

    // NO UNREGULARISED ATTENDANCE. A heavy read over the attendance batch, so
    // it runs before the transaction rather than inside it holding the lock.
    if (typeof this.unregularisedDays === "function") {
      const dates = await this.unregularisedDays(employeeId, endedOn);
      if (dates && dates.length > 0) {
        const err = new ConflictError(unregularisedMessage(employeeId, dates));
        err.detail = { error: "RESIGN_BLOCKED_MISSING_ATTENDANCE" };
        throw err;
      }
    }

    return this.repo.withTransaction(async (tx) => {
      const employee = await this.repo.lockEmployee(tx, employeeId);
      if (!employee) throw new NotFoundError(`employee ${employeeId} does not exist`);
      if (Number(employee.status) !== STATUS.ACTIVE) {
        throw new ConflictError(`employee ${employeeId} is not currently active`);
      }

      let current = await this.lifecycleRepo.getLatestPeriod(tx, employeeId);
      if (!current) {
        // NO PERIOD AT ALL. Nothing runs the reconciler on a schedule, so an
        // active employee added outside `createEmployee` never got their first
        // period. C1c opens it here from the master's own joining date, in
        // this transaction, so a refusal below leaves nothing behind.
        await this._reconcile(tx, employeeId, "create", actorEmployeeId);
        current = await this.lifecycleRepo.getLatestPeriod(tx, employeeId);
      }
      // AN UNRECORDED REJOIN whose date the master already holds: a joining
      // date later than the closed period's end. Opened from that date.
      if (current && isUnrecordedRejoin(employee, current, dateOnly(employee.date_of_joining))) {
        await this._reconcile(tx, employeeId, "rejoin", actorEmployeeId);
        current = await this.lifecycleRepo.getLatestPeriod(tx, employeeId);
      }
      // Otherwise a CLOSED latest period is NOT repaired here: when they
      // rejoined is a fact only HR has, so the message asks for it.
      if (!current || current.period_state !== "open") {
        const closedOn = current ? dateOnly(current.ended_on) : null;
        if (closedOn) {
          throw new ConflictError(
            `employee ${employeeId} is active, but their last employment ended on ${closedOn} and no rejoin was ` +
              `recorded. If they came back, correct the Date of Joining to the day they rejoined (after ` +
              `${closedOn}), then record the resignation.`
          );
        }
        throw new ConflictError(
          `employee ${employeeId} has no open employment period to close` +
            (current ? ` (the latest one is already closed, with no end date)` : "") +
            `; the lifecycle data disagrees with the master and must be reviewed before a resignation is recorded.`
        );
      }
      const joinedOn = dateOnly(current.joined_on);
      if (joinedOn !== null && endedOn < joinedOn) {
        throw new ValidationError(
          `resignation_date '${endedOn}' precedes the current period's joining date '${joinedOn}'`
        );
      }

      // NOT INTO A MONTH WHOSE SALARY IS ALREADY PROCESSED.
      await this._refuseProcessedMonth(tx, employeeId, endedOn);

      // NOTHING MAY BE LEFT PENDING. Once inactive, the employee's open
      // requests leave the approvers' queues and can no longer be decided.
      if (typeof this.repo.findResignBlockers === "function") {
        const blockers = await this.repo.findResignBlockers(tx, employeeId);
        if (blockers && blockers.length > 0) {
          const err = new ConflictError(resignBlockedMessage(employeeId, blockers));
          err.detail = { error: "RESIGN_BLOCKED_PENDING" };
          throw err;
        }
      }

      const affected = await this.repo.markResigned(tx, employeeId, endedOn);
      if (affected === 0) throw new ConflictError(`employee ${employeeId} was changed concurrently`);

      // AN EXITED EMPLOYEE IS PAID IN CASH BY DEFAULT. A month not yet
      // initialized picks this up from `defaultPayType`; one already
      // initialized is moved here. The month is not processed - refused above.
      let payTypeDefaultedToCash = false;
      if (typeof this.repo.defaultExitMonthPayTypeToCash === "function") {
        payTypeDefaultedToCash = await this.repo.defaultExitMonthPayTypeToCash(
          tx,
          employeeId,
          Number(endedOn.slice(0, 4)),
          Number(endedOn.slice(5, 7)),
          actorEmployeeId
        );
      }

      const outcome = await this._reconcile(tx, employeeId, "resign", actorEmployeeId);
      const sessionsRevoked = await this._revokeIfOwed(tx, outcome);
      // THE BROADEST CLEANUP THIS SYSTEM PERFORMS rides on this transaction:
      // employment ending closes every managed claim, MANUAL included, and
      // reaches every employee-managed group. Queued here so it cannot be
      // lost between the commit and the process that would have queued it.
      await this._enqueueMembership(tx, employeeId, JOB_REASON.RESIGNED, actorEmployeeId);

      // The supporting record, linked to both the employee and the period it
      // belongs to, because for a resignation C2 performed itself both are
      // known. Old ambiguous name-keyed rows are never touched.
      let resignationId = null;
      if (input.reason_type) {
        resignationId = await this.repo.createResignationRecord(tx, {
          employee_id: employeeId,
          period_id: current.period_id,
          employee_name: employee.employee_name,
          reason: input.reason || input.reason_type,
          reason_type: input.reason_type,
          resignation_date: endedOn,
        });
      }

      this._log(logger.LEVEL.INFO, "RESIGN", `employee ${employeeId} resigned on ${endedOn}`, {
        employeeId,
        actorEmployeeId,
      });
      return {
        code: 200,
        employee_id: employeeId,
        lifecycle_action: outcome.action,
        closed_period_no: current.period_no,
        ended_on: endedOn,
        resignation_id: resignationId,
        sessions_revoked: sessionsRevoked,
        pay_type_defaulted_to_cash: payTypeDefaultedToCash,
      };
    });
  }

  /**
   * A RESIGNATION DATE MAY NOT FALL IN A MONTH WHOSE SALARY IS PROCESSED.
   * That month's pay was approved and locked on the basis that the employee
   * was employed through it; ending their employment inside it afterwards
   * would leave the locked pay and the employment record disagreeing, with
   * no way to recalculate.
   */
  async _refuseProcessedMonth(tx, employeeId, date) {
    if (typeof this.repo.isSalaryProcessed !== "function") return;
    const year = Number(date.slice(0, 4));
    const month = Number(date.slice(5, 7));
    if (await this.repo.isSalaryProcessed(tx, employeeId, year, month)) {
      const err = new ConflictError(
        `Salary for ${monthLabel(year, month)} is already processed for employee ${employeeId}, ` +
          `so the resignation date cannot be '${date}'. Choose a date in a month whose salary is not yet processed.`
      );
      err.detail = { error: "RESIGN_DATE_IN_PROCESSED_MONTH", year, month };
      throw err;
    }
  }

  /* ==================================================================== */
  /*  correct resignation date                                            */
  /* ==================================================================== */
  /**
   * HR corrects a resignation date that was entered wrongly. Behind
   * `employee_resign` at the route - whoever may record a resignation may
   * correct the date they recorded. The employee stays resigned: only the
   * date moves, on the master row, on the closed period (C1c records a
   * `period_corrected` event with the old and new value), on the supporting
   * resignation row, and on any F&F case or payrun snapshot not yet settled.
   *
   * REFUSED when payroll has already been settled on either date:
   *   - the NEW date falls in a month whose salary is processed;
   *   - a processed month's pay was taken with the OLD date;
   *   - the F&F for the old date is already settled.
   */
  async correctResignationDate(employeeId, input, { actorEmployeeId = null } = {}) {
    const endedOn = effectiveDate(input && input.resignation_date, "resignation_date");
    rejectFutureDate(endedOn, "resignation_date");
    const reasonText =
      input && input.correction_reason !== undefined && input.correction_reason !== null
        ? String(input.correction_reason).trim()
        : "";
    if (!reasonText) throw new ValidationError("correction_reason is required");

    return this.repo.withTransaction(async (tx) => {
      const employee = await this.repo.lockEmployee(tx, employeeId);
      if (!employee) throw new NotFoundError(`employee ${employeeId} does not exist`);
      if (Number(employee.status) === STATUS.ACTIVE) {
        throw new ConflictError(`employee ${employeeId} is active; there is no resignation date to correct`);
      }

      const current = await this.lifecycleRepo.getLatestPeriod(tx, employeeId);
      if (!current || current.period_state !== "closed") {
        throw new ConflictError(
          `employee ${employeeId} has no closed employment period; the lifecycle data disagrees with ` +
            `the master and must be reviewed before the resignation date is corrected.`
        );
      }
      const previous = dateOnly(current.ended_on) || dateOnly(employee.resignation_date);
      if (previous === endedOn && dateOnly(employee.resignation_date) === endedOn) {
        throw new ValidationError("nothing to change");
      }
      const joinedOn = dateOnly(current.joined_on);
      if (joinedOn !== null && endedOn < joinedOn) {
        throw new ValidationError(
          `resignation_date '${endedOn}' precedes the current period's joining date '${joinedOn}'`
        );
      }

      await this._refuseProcessedMonth(tx, employeeId, endedOn);

      // PAYROLL ALREADY TAKEN WITH THE OLD DATE. A processed month stays as
      // it was paid; one not yet processed follows the correction.
      let movedPayrunRows = 0;
      let fnfMoved = false;
      if (previous !== null && previous !== endedOn) {
        if (typeof this.repo.listPayrunRowsWithResignation === "function") {
          const rows = (await this.repo.listPayrunRowsWithResignation(tx, employeeId, previous)) || [];
          const processed = rows.filter((r) => Number(r.processed) === 1);
          if (processed.length > 0) {
            const months = processed.map((r) => monthLabel(Number(r.period_year), Number(r.period_month)));
            const err = new ConflictError(
              `Salary for ${months.join(", ")} was already processed with the resignation date '${previous}' ` +
                `for employee ${employeeId}, so that date can no longer be corrected.`
            );
            err.detail = { error: "RESIGN_DATE_USED_BY_PROCESSED_SALARY" };
            throw err;
          }
          movedPayrunRows = await this.repo.moveUnprocessedPayrunResignation(
            tx,
            employeeId,
            previous,
            endedOn,
            rows.map((r) => r.payrun_employee_id)
          );
        }
        if (typeof this.repo.findFnfCase === "function") {
          const fnf = await this.repo.findFnfCase(tx, employeeId, previous);
          if (fnf && fnf.status === "SETTLED") {
            const err = new ConflictError(
              `The F&F for employee ${employeeId}'s exit on '${previous}' is already settled, so the ` +
                `resignation date can no longer be corrected. Reopen the F&F first.`
            );
            err.detail = { error: "RESIGN_DATE_FNF_SETTLED" };
            throw err;
          }
          if (fnf) {
            if (await this.repo.findFnfCase(tx, employeeId, endedOn)) {
              throw new ConflictError(`employee ${employeeId} already has an F&F case for '${endedOn}'`);
            }
            fnfMoved = (await this.repo.moveFnfCase(tx, fnf.fnf_settlement_id, endedOn)) > 0;
          }
        }
      }

      await this.repo.setResignationDate(tx, employeeId, endedOn);
      if (typeof this.repo.setResignationRecordDate === "function") {
        await this.repo.setResignationRecordDate(tx, employeeId, current.period_id, endedOn);
      }
      const period = await this.lifecycle.correctEndedOn(employeeId, endedOn, {
        tx,
        actorEmployeeId,
        audit: {
          source: "resignation_date_action",
          correction_reason: reasonText,
          previous_resignation_date: dateOnly(employee.resignation_date),
          new_resignation_date: endedOn,
        },
      });

      this._log(
        logger.LEVEL.INFO,
        "RESIGNATION-DATE",
        `employee ${employeeId} resignation date corrected ${previous} -> ${endedOn}`,
        { employeeId, actorEmployeeId }
      );
      return {
        code: 200,
        employee_id: employeeId,
        period_no: period.period_no,
        previous_resignation_date: previous,
        resignation_date: endedOn,
        payrun_rows_moved: movedPayrunRows,
        fnf_case_moved: fnfMoved,
      };
    });
  }

  /* ==================================================================== */
  /*  rejoin                                                              */
  /* ==================================================================== */
  /**
   * The same person, the same `employee_id`, a new period.
   *
   * C1c will only accept a joining date it can tell apart from the previous
   * spell's, which means the previous period's `ended_on` must be known. For
   * 93 historical periods it is not. Rather than let the rejoin open with no
   * joining date - silently losing the date HR just typed - the action either
   * takes `previous_ended_on` from the caller and fills that gap through
   * C1c's own NULL-only path, or refuses and says which date is missing.
   * Nothing is guessed either way.
   */
  async rejoinEmployee(employeeId, input, { actorEmployeeId = null, canApproveRehireException = false } = {}) {
    const joinedOn = effectiveDate(input.date_of_joining, "date_of_joining");
    rejectOutsideJoiningWindow(joinedOn, this.today());

    return this.repo.withTransaction(async (tx) => {
      const employee = await this.repo.lockEmployee(tx, employeeId);
      if (!employee) throw new NotFoundError(`employee ${employeeId} does not exist`);
      if (Number(employee.status) === STATUS.ACTIVE) {
        throw new ConflictError(`employee ${employeeId} is already active`);
      }

      const previous = await this.lifecycleRepo.getLatestPeriod(tx, employeeId);
      if (!previous) throw new ConflictError(`employee ${employeeId} has no employment history to rejoin from`);
      if (previous.period_state !== "closed") {
        throw new ConflictError(
          `employee ${employeeId}'s latest period (${previous.period_no}) is still open; it must be ` +
            `closed by a resignation before a rejoin can be recorded.`
        );
      }

      // The previous spell's end must be known for the new date to be judged
      // against it. HR may supply it here if it was never recorded.
      let previousEnded = dateOnly(previous.ended_on);
      let filledPreviousEnd = null;
      if (previousEnded === null) {
        if (input.previous_ended_on === undefined || input.previous_ended_on === null) {
          throw new ValidationError(
            `employee ${employeeId}'s previous period (${previous.period_no}) has no recorded end date, ` +
              `so a rejoin date cannot be checked against it. Supply 'previous_ended_on' with the date that ` +
              `employment actually ended, or resolve the period from the review queue first.`
          );
        }
        previousEnded = effectiveDate(input.previous_ended_on, "previous_ended_on");
        rejectFutureDate(previousEnded, "previous_ended_on");
        const prevJoined = dateOnly(previous.joined_on);
        if (prevJoined !== null && previousEnded < prevJoined) {
          throw new ValidationError(
            `previous_ended_on '${previousEnded}' precedes that period's joining date '${prevJoined}'`
          );
        }
        // C1c's own fill: it writes only where the column is still NULL, so
        // a known historical end date can never be overwritten from here.
        const filled = await this.lifecycleRepo.fillNullDate(tx, previous.period_id, "ended_on", previousEnded, {
          needs_review: dateOnly(previous.joined_on) === null,
          actor_employee_id: actorEmployeeId,
        });
        if (filled === 0) throw new ConflictError("the previous period's end date was set concurrently");
        filledPreviousEnd = previousEnded;
      }

      if (joinedOn <= previousEnded) {
        throw new ValidationError(
          `date_of_joining '${joinedOn}' must be after the previous period ended on '${previousEnded}'`
        );
      }

      /*
       * THE REHIRE GATE, decided here under the employee lock and inside the
       * rejoin's transaction - the backend, not a screen. The assessment is
       * the one of the exit being rejoined FROM (the previous period's end).
       */
      let rehireException = null;
      if (this.rehireGate) {
        const assessment = await this.rehireGate.rehireForExitTx(tx, employeeId, previousEnded);
        const decision = decideRehire({
          assessment,
          canApprove: canApproveRehireException === true,
          reason: input.rehire_exception_reason,
        });
        if (!decision.allowed) {
          const err = new ConflictError(decision.message);
          err.httpCode = decision.code === "REHIRE_APPROVAL_REQUIRED" ? 403 : 422;
          err.detail = { error: decision.code, rehire_eligibility: assessment.eligibility };
          throw err;
        }
        if (decision.exception) rehireException = { ...assessment, reason: decision.reason };
      }

      const affected = await this.repo.markRejoined(tx, employeeId, joinedOn);
      if (affected === 0) throw new ConflictError(`employee ${employeeId} was changed concurrently`);

      const outcome = await this._reconcile(tx, employeeId, "rejoin", actorEmployeeId);
      const sessionsRevoked = await this._revokeIfOwed(tx, outcome);
      const opened = await this.lifecycleRepo.getLatestPeriod(tx, employeeId);
      // The approved exception, audited in the SAME transaction as the rejoin.
      if (rehireException) {
        await this.rehireGate.recordRehireExceptionTx(tx, {
          fnf_settlement_id: rehireException.fnf_settlement_id,
          rehire_assessment_id: rehireException.rehire_assessment_id,
          employee_id: employeeId,
          eligibility: rehireException.eligibility,
          conditions: rehireException.conditions,
          reason: rehireException.reason,
          rejoin_date: joinedOn,
          approved_by: actorEmployeeId,
        });
      }
      // Rejoining re-derives the RULE claims from the mappings. It does NOT
      // revive a MANUAL grant that employment ended closed - that was a
      // person's decision about a person in a job, and giving it back is a
      // person's decision too.
      await this._enqueueMembership(tx, employeeId, JOB_REASON.REJOINED, actorEmployeeId);

      this._log(logger.LEVEL.INFO, "REJOIN", `employee ${employeeId} rejoined on ${joinedOn}`, {
        employeeId,
        actorEmployeeId,
      });
      return {
        code: 200,
        employee_id: employeeId,
        lifecycle_action: outcome.action,
        new_period_no: opened ? opened.period_no : null,
        joined_on: joinedOn,
        filled_previous_ended_on: filledPreviousEnd,
        sessions_revoked: sessionsRevoked,
      };
    });
  }

  /* ==================================================================== */
  /*  Aadhaar, after the fact                                             */
  /* ==================================================================== */
  /**
   * Attaches a verified Aadhaar to an employee who already exists.
   *
   * This is the other half of "Skip for now". An employee created without an
   * Aadhaar is a complete employee - they can be paid, rostered and resigned -
   * and their Aadhaar can arrive a week or a year later. It attaches to the
   * SAME permanent employee_id; nothing here creates an employee.
   *
   * The duplicate check runs again, under the same unique index Create uses,
   * so an Aadhaar can never end up on two employee_ids by coming in through
   * this door instead.
   */
  async attachAadhaar(employeeId, input, { actorEmployeeId = null } = {}) {
    if (!this.aadhaar) throw new ValidationError("Aadhaar verification is not configured on this server");
    const verificationId = input && input.aadhaar_verification_id;
    if (verificationId === undefined || verificationId === null) {
      throw new ValidationError("aadhaar_verification_id is required");
    }

    return this.repo.withTransaction(async (tx) => {
      const employee = await this.repo.lockEmployee(tx, employeeId);
      if (!employee) throw new NotFoundError(`employee ${employeeId} does not exist`);

      const already = await this.aadhaar.getIdentity(employeeId);
      if (already) {
        throw new ConflictError(
          `employee ${employeeId} already has a verified Aadhaar on record (ending ${already.aadhaar_last4}). ` +
            "Nothing was changed."
        );
      }

      // Throws a ConflictError carrying `existing_employee_id` when this
      // Aadhaar belongs to somebody else - the fingerprint is unique, and the
      // check runs inside this transaction under that index.
      const attached = await this.aadhaar.attachToEmployee(tx, verificationId, employeeId, {
        actorEmployeeId,
      });

      // The verified demographics fill only what is still blank. An employee
      // who has been working for a year has a name, a date of birth and an
      // address that HR has since corrected; a KYC payload does not overwrite
      // them.
      const demographic = attached.demographic_fields || {};
      const applicable = Object.keys(demographic).filter((k) => {
        const current = employee[k];
        return current === undefined || current === null || String(current).trim() === "";
      });
      // VERIFIED BY THE QR: UIDAI's own date of birth, gender, address and
      // father's name REPLACE what is on the record, blank or not - they
      // are what the Aadhaar itself says. Other paths only fill blanks.
      const authoritative = attached.authoritative_fields || {};
      const replaced = Object.keys(authoritative).filter((k) => String(employee[k] ?? "") !== String(authoritative[k]));
      const updates = {
        ...Object.fromEntries(applicable.map((k) => [k, demographic[k]])),
        ...Object.fromEntries(replaced.map((k) => [k, authoritative[k]])),
      };
      if (Object.keys(updates).length) {
        await this.repo.updateEmployee(tx, employeeId, updates);
      }

      this._log(logger.LEVEL.INFO, "AADHAAR-ATTACHED", `employee ${employeeId}: Aadhaar attached after creation`, {
        employeeId,
        actorEmployeeId,
        replacedByQr: replaced,
      });

      return {
        code: 200,
        employee_id: employeeId,
        aadhaar_status: "VERIFIED",
        aadhaar: {
          aadhaar_last4: attached.aadhaar_last4,
          verified_at: attached.verified_at,
          verification_id: verificationId,
          demographic_fields_applied: [...new Set([...applicable, ...replaced])],
        },
      };
    });
  }

  /**
   * VERIFIED or PENDING, derived - never stored.
   *
   * There is no "Aadhaar pending" row anywhere, because a pending Aadhaar is
   * the ABSENCE of one. Writing a placeholder verification row for every
   * employee who skipped would mean a table of rows that verify nothing, and
   * an existing employee who never had an Aadhaar would need one backfilled.
   * Deriving it means the 630 employees already in the master answer PENDING
   * correctly today, with no migration and no invented data.
   */
  async getAadhaarStatus(employeeId) {
    const header = await this.repo.getEmployeeHeader(employeeId);
    if (!header) throw new NotFoundError(`employee ${employeeId} does not exist`);
    if (!this.aadhaar) {
      return {
        employee_id: header.employee_id,
        employee_name: header.employee_name,
        aadhaar_status: "PENDING",
        aadhaar_last4: null,
        verified_at: null,
        name_as_per_aadhaar: null,
        can_verify_now: false,
        message: "Aadhaar verification is not configured on this server.",
      };
    }

    const identity = await this.aadhaar.getIdentity(employeeId);
    if (!identity) {
      return {
        employee_id: header.employee_id,
        employee_name: header.employee_name,
        aadhaar_status: "PENDING",
        aadhaar_last4: null,
        verified_at: null,
        name_as_per_aadhaar: null,
        can_verify_now: true,
        message: "No Aadhaar on record. It can be verified at any time and attached to this employee.",
      };
    }
    // HOW it was verified - shown on the profile, because a manual approval
    // by HR is a different assurance from UIDAI's own signature.
    let verification = null;
    try {
      verification = identity.verification_id ? await this.aadhaar.getVerification(identity.verification_id) : null;
    } catch (err) {
      verification = null;
    }
    const provider = verification ? String(verification.provider || "") : "";
    const method =
      provider === "uidai_secure_qr" ? "QR" : provider === "manual_hr" || provider === "manual" ? "MANUAL" : provider === "sandbox" ? "DIGILOCKER" : null;
    return {
      employee_id: header.employee_id,
      employee_name: header.employee_name,
      aadhaar_status: "VERIFIED",
      verification_method: method,
      verified_by_employee_id: method === "MANUAL" && verification ? verification.consent_actor_employee_id || null : null,
      aadhaar_last4: identity.aadhaar_last4,
      verified_at: identity.verified_at || null,
      // THE VERIFIED LEGAL NAME, kept apart from the operational
      // `new_employee.employee_name`. It is a name, not an identifier, and
      // showing it beside the operational one is the point of storing it -
      // so that editing the display name can no longer lose what the
      // Aadhaar actually said. Never editable through Employee Master.
      name_as_per_aadhaar: identity.name_as_per_aadhaar || null,
      can_verify_now: false,
      message: `Aadhaar ending ${identity.aadhaar_last4} is verified against this employee.`,
    };
  }

  /* ==================================================================== */
  /*  the pre-create duplicate warning                                    */
  /* ==================================================================== */
  /**
   * "Have we got this person already?", for a create with no Aadhaar.
   *
   * ADVISORY ONLY. It returns what it found and a suggested action; it never
   * merges, never rejoins, and never prevents a create. HR reviews and
   * decides, which is why the response is shaped for a screen rather than for
   * a branch.
   *
   * ============================== BRANCH SCOPE IS APPLIED TO THE ANSWER ====
   *
   * The SEARCH is company-wide and must stay that way. The duplicate that
   * matters most is the one at ANOTHER branch - the person who left
   * Moolakulam being onboarded again at Kathirkamam - so a query narrowed to
   * the caller's branches would hide exactly the case this exists to catch,
   * and would tell a manager "No possible duplicate found" when there is one.
   *
   * What is scoped is what comes BACK:
   *
   *   inside the caller's branches   the full match - id, name, branch,
   *                                  designation, confidence, and whether to
   *                                  Rejoin - exactly as before.
   *   outside them                   the FACT that one exists, and nothing
   *                                  else. No employee id, no name, no
   *                                  branch, no designation, no employment
   *                                  state, no matched-on reason, AND NO
   *                                  COUNT. The screen is told to send the
   *                                  manager to HR, who are company-wide and
   *                                  can see the record.
   *
   * NOT EVEN HOW MANY. A store manager needs to know that somebody already
   * exists and that HR own it; whether one, two or three people outside their
   * branch matched is a fact about other branches. `count` therefore describes
   * `matches` alone - a restricted-only answer is `possible_duplicates: true`
   * with `count: 0` - because a count that included them would disclose by
   * arithmetic precisely what leaving them out of `matches` withholds.
   *
   * @param visibleStoreIds null for a company-wide caller (HR, an
   *   administrator, an internal caller); otherwise the branches whose matches
   *   may be returned in full, with `[]` meaning none of them may.
   */
  async findPossibleDuplicates(input, { limit = 25, visibleStoreIds = null } = {}) {
    const name = input && input.employee_name ? String(input.employee_name) : "";
    const contact = normaliseContact(input && input.primary_contact_number);
    const dob = normaliseDob(input && input.dob);
    const tokens = searchableNameTokens(name);

    if (!contact && !dob && tokens.length === 0) {
      throw new ValidationError(
        "at least one of employee_name, primary_contact_number or dob is needed to check for duplicates"
      );
    }

    const candidates = await this.repo.findPossibleDuplicates(
      { name_tokens: tokens, contact, dob },
      limit
    );

    // PARTITIONED BEFORE RANKING, on the raw rows, so a restricted candidate
    // never becomes a match object at all. Scoring it and then trying to strip
    // the identifying fields afterwards would be one forgotten key away from a
    // leak; not building the object is not.
    const scoped = Array.isArray(visibleStoreIds);
    const visibleRows = [];
    const restrictedRows = [];
    for (const row of candidates || []) {
      if (!scoped || visibleStoreIds.map(Number).includes(Number(row.store_id))) {
        visibleRows.push(row);
      } else {
        restrictedRows.push(row);
      }
    }

    const ranked = { employee_name: name, primary_contact_number: contact, dob };
    const matches = rankCandidates(ranked, visibleRows);
    // Ranked too, and then thrown away except for its length: `rankCandidates`
    // is what decides whether a candidate is a real match or a coincidence -
    // a shared birthday and nothing else is dropped - so counting raw rows
    // would report duplicates the caller's own branch would not have been
    // shown either.
    // Reduced to a BOOLEAN, not a count. A store manager needs to know that
    // somebody already exists and that HR own it; how MANY people outside
    // their branch matched is a fact about other branches and is not theirs.
    //
    // It is still RANKED before being reduced: `rankCandidates` is what
    // decides whether a candidate is a real match or a coincidence - a shared
    // birthday and nothing else is dropped - so testing the raw rows would
    // send a manager to HR over somebody their own branch would never have
    // been shown either.
    const restricted = rankCandidates(ranked, restrictedRows).length > 0;
    const inactive = matches.filter((m) => !m.is_active);

    return {
      code: 200,
      searched_on: {
        employee_name: name || null,
        // Whether a mobile was searched, never the number back again.
        primary_contact_number: contact ? true : false,
        dob: dob ? true : false,
      },
      possible_duplicates: matches.length > 0 || restricted,
      // Always false. Said explicitly so C3 cannot mistake this for a gate.
      blocking: false,
      // `count` DESCRIBES `matches` AND NOTHING ELSE. Counting the restricted
      // ones into it would disclose by arithmetic exactly what leaving them
      // out of `matches` withholds - a caller seeing `count: 3, matches: []`
      // has been told how many people outside their branch matched. So a
      // restricted-only answer is `possible_duplicates: true` with `count: 0`,
      // and the message is what carries the finding.
      count: matches.length,
      suggested_action: inactive.length
        ? "rejoin"
        : matches.length
        ? "review"
        : restricted
        ? "contact_hr"
        : "create",
      message: matches.length
        ? "Possible existing employee found. Review before creating a new employee ID."
        : restricted
        ? "Employee already exists. Please contact HR."
        : "No possible duplicate found.",
      matches,
    };
  }

  /* ==================================================================== */
  /*  reads                                                               */
  /* ==================================================================== */
  async getLifecycleHistory(employeeId) {
    const header = await this.repo.getEmployeeHeader(employeeId);
    if (!header) throw new NotFoundError(`employee ${employeeId} does not exist`);
    const [periods, events] = await Promise.all([
      this.repo.getPeriods(employeeId),
      this.repo.getEvents(employeeId),
    ]);
    return {
      employee_id: header.employee_id,
      employee_name: header.employee_name,
      status: Number(header.status),
      is_active: Number(header.status) === STATUS.ACTIVE,
      current: {
        date_of_joining: header.date_of_joining,
        resignation_date: header.resignation_date,
        store_id: header.store_id,
        outlet_nickname: header.outlet_nickname,
        designation_id: header.designation_id,
        designation_name: header.designation_name,
        department_id: header.department_id,
        department_name: header.department_name,
        shift_id: header.shift_id,
      },
      periods,
      events,
    };
  }

  async getReviewList(options) {
    const storeIds = options && options.storeIds !== undefined ? options.storeIds : null;
    const [items, total] = await Promise.all([
      this.repo.getReviewList(options),
      this.repo.countReviewList(storeIds),
    ]);
    return { total, count: items.length, items };
  }
}

module.exports = (employeeMasterRepo, lifecycleUsecase, lifecycleRepo, aadhaarUsecase, workShiftLookup) =>
  new EmployeeMasterUsecase(employeeMasterRepo, lifecycleUsecase, lifecycleRepo, aadhaarUsecase, workShiftLookup);
module.exports.EmployeeMasterUsecase = EmployeeMasterUsecase;
module.exports.effectiveDate = effectiveDate;
module.exports.rejectFutureDate = rejectFutureDate;
module.exports.JOINING_DATE_SOURCE = JOINING_DATE_SOURCE;
module.exports.ValidationError = ValidationError;
module.exports.ConflictError = ConflictError;
module.exports.NotFoundError = NotFoundError;
