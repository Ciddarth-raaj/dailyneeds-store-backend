const express = require("express");
const Joi = require("@hapi/joi");
const P = require("../constants/hr_permissions");
const { EDITABLE_FIELDS } = require("../repository/employee_master");
const { DIRECTORY_POPULATION, populationFromQuery } = require("../repository/employee_scope");
const { getClientIp } = require("../utils/ip");
const { digilockerRedirectUrl } = require("../utils/digilocker_redirect");
const { requireAdmin } = require("../middlewares/admin_only");
const { EMPLOYMENT_TYPES, GRADES } = require("../utils/employment_classification");
const { MAX_EXTRA_BREAK_HOURS } = require("../utils/employee_extra_break");

const router = express.Router();

/**
 * Stage 0C / C2 — the local employee-master API, mounted at /hr.
 *
 * A separate router rather than four more routes bolted onto the 600-line
 * employee router: these are the lifecycle actions, they carry their own
 * permissions, and keeping them together is what lets C3 find them.
 *
 * B3 IS UNCHANGED AND STILL AUTHORITATIVE. `filterResponse` and `guardWrite`
 * are applied to this router exactly as they are to /employee, so a caller
 * without `view_employee_sensitive` never sees salary, bank, PAN, Aadhaar,
 * UAN, PF or ESI here, and a body that so much as mentions one of them is
 * refused unless the caller holds `edit_employee_sensitive`. HR owning the
 * employee record does not make HR entitled to everything on it.
 */
class EmployeeMasterRoutes {
  constructor(
    employeeMasterUsecase,
    permissions,
    sensitive,
    aadhaarUsecase,
    bankUsecase,
    statusSummaryUsecase,
    ifscLookupUsecase,
    branchScope,
    outletUsecase,
    attendanceModeUsecase
  ) {
    // EMPLOYEE BRANCH SCOPE. Required, not optional - see routes/employee.js.
    if (!branchScope) {
      throw new Error("routes/employee_master: the employee branch scope is required");
    }
    this.branchScope = branchScope;
    this.usecase = employeeMasterUsecase;
    this.permissions = permissions;
    this.sensitive = sensitive;
    this.aadhaar = aadhaarUsecase || null;
    this.bank = bankUsecase || null;
    this.statusSummary = statusSummaryUsecase || null;
    this.ifsc = ifscLookupUsecase || null;
    // READ-ONLY, and only ever `getDirectory()`. Used to put a NAME on the
    // branches the scope already decided - see `/employees/outlets`.
    this.outlets = outletUsecase || null;
    // Employment Details -> Attendance Calculation Type (effective-dated).
    this.attendanceMode = attendanceModeUsecase || null;
    this.setupRoutes();
  }

  /** Errors carry their own status; anything else is a 500 without detail. */
  _fail(res, err) {
    if (err && err.httpCode) {
      // A refusal that knows WHICH employee already holds this Aadhaar is far
      // more useful than one that does not - it is what turns "refused" into
      // "use Rejoin on 412". Allowlisted by key rather than spread, so an
      // error can never widen this response by attaching something else.
      const detail =
        err.detail && Number.isInteger(Number(err.detail.existing_employee_id))
          ? { existing_employee_id: Number(err.detail.existing_employee_id) }
          : {};
      // The rehire gate's refusal says which approval is missing.
      if (err.detail && typeof err.detail.error === "string" && /^REHIRE_/.test(err.detail.error)) {
        detail.error = err.detail.error;
        if (["NO", "CONDITIONAL"].includes(err.detail.rehire_eligibility)) {
          detail.rehire_eligibility = err.detail.rehire_eligibility;
        }
      }
      res.json({ code: err.httpCode, msg: err.message, ...detail });
      return;
    }
    if (err && err.name === "ValidationError") {
      res.json({ code: 422, msg: err.toString() });
      return;
    }
    console.log(err);
    res.json({ code: 500, msg: "An error occurred !" });
  }

  /** The acting employee, for the lifecycle event's actor column. */
  _actor(req) {
    const id = req.auth && req.auth.employeeId;
    return Number.isInteger(Number(id)) && Number(id) > 0 ? Number(id) : null;
  }

  setupRoutes() {
    router.use(this.sensitive.filterResponse);
    router.use(this.sensitive.guardWrite);

    /**
     * EMPLOYEE BRANCH SCOPE. Every route below that names an employee carries
     * `this.branchScope.requireEmployeeInScope()` immediately after its
     * permission check, so an employee outside the caller's branches is
     * refused whatever that caller's keys say they may do to employees they
     * CAN reach - and a non-existent id gets the same refusal, so ids cannot
     * be enumerated by watching the answer change.
     *
     * Attached PER ROUTE rather than mounted once on `/employee/:employee_id`,
     * because `router.use` matches by prefix and would also have caught
     * `POST /employee/check-duplicate`, which names no employee. That route
     * and `POST /employee` are scoped in their own handlers instead.
     */

    /* ------------------------------------------------------------ create */
    router.post("/employee", this.permissions.require(P.EMPLOYEE_CREATE), async (req, res) => {
      try {
        const schema = Joi.object()
          .keys({
            employee_name: Joi.string().trim().min(1).required(),
            date_of_joining: Joi.string().required(),
            store_id: Joi.number().integer().positive().required(),
            designation_id: Joi.number().integer().positive().required(),
            department_id: Joi.number().integer().positive().required(),
            shift_id: Joi.number().integer().positive().optional(),
            // M1. The initial work shift, from the NEW work shift master
            // (`work_shift`), chosen on the Employment stage. COMPULSORY: an
            // employee is not created without a shift. The usecase refuses an
            // unknown or inactive shift, exactly as the assignment endpoint does.
            default_work_shift_id: Joi.number().integer().positive().required(),
            primary_contact_number: Joi.string().trim().optional(),
            father_name: Joi.string().allow("", null).optional(),
            dob: Joi.string().allow("", null).optional(),
            gender: Joi.string().allow("", null).optional(),
            marital_status: Joi.string().allow("", null).optional(),
            marriage_date: Joi.string().allow("", null).optional(),
            spouse_name: Joi.string().allow("", null).optional(),
            permanent_address: Joi.string().allow("", null).optional(),
            residential_address: Joi.string().allow("", null).optional(),
            alternate_contact_number: Joi.string().allow("", null).optional(),
            email_id: Joi.string().trim().allow("", null).optional(),
            blood_group: Joi.string().allow("", null).optional(),
            qualification: Joi.string().allow("", null).optional(),
            introducer_name: Joi.string().allow("", null).optional(),
            introducer_details: Joi.string().allow("", null).optional(),
            previous_experience: Joi.string().allow("", null).optional(),
            additional_course: Joi.string().allow("", null).optional(),
            uniform_qty: Joi.number().allow("", null).optional(),
            // COMPULSORY: an employee is not created without a photo.
            employee_image: Joi.string().trim().min(1).required(),
            telegram_username: Joi.string().allow("", null).optional(),
            online_portal: Joi.number().optional(),
            // CLASSIFICATION ONLY, and fixed sets. Declared with `valid` so an
            // unsupported value is refused at the edge as well as in
            // `utils/employment_classification.js` - which stays the one
            // definition, imported here rather than retyped. Optional and
            // blankable: a hire nobody has classified yet is created with
            // both NULL, exactly like every existing employee.
            employment_type: Joi.string().valid(EMPLOYMENT_TYPES).allow("", null).optional(),
            grade: Joi.string().valid(GRADES).allow("", null).optional(),
            // EXTRA BREAK HOURS, in hours with decimals (half an hour is 0.5).
            // Optional and blankable: a hire nobody has given an extra break
            // is created with NULL, which is no extra break at all. The bound
            // and the rounding live in `utils/employee_extra_break.js`, which
            // the usecase applies - this only refuses what is not a number.
            extra_break_hours: Joi.number().min(0).max(MAX_EXTRA_BREAK_HOURS).allow("", null).optional(),
            // Stage 0C / C2. When present, the employee is created with a
            // verified Aadhaar identity attached in the same transaction.
            aadhaar_verification_id: Joi.number().integer().positive().optional(),
          })
          // employee_id is absent on purpose: the database allocates it, and
          // accepting one from a client is what would make identity guessable.
          .unknown(false);

        const isValid = Joi.validate(req.body, schema);
        if (isValid.error !== null) throw isValid.error;

        // BRANCH-SCOPED CALLERS CREATE INTO THEIR OWN BRANCH ONLY. `store_id`
        // is required by the schema, so there is always a branch to check.
        const target = await this.branchScope.checkTargetBranch(req, req.body.store_id);
        if (!target.ok) {
          this.branchScope.refuse(res, target);
          res.end();
          return;
        }

        res.json(await this.usecase.createEmployee(req.body, { actorEmployeeId: this._actor(req) }));
      } catch (err) {
        this._fail(res, err);
      }
      res.end();
    });

    /* ----------------------------------------------- onboarding: education */
    /**
     * M1. Stage 4 of Add Employee. The Employee ID exists after stage 3, and
     * the same `employee_create` holder finishes Education on it here -
     * WITHOUT needing `employee_edit`, which is the profile's key and would
     * open every ordinary column. This route accepts the three education
     * columns and nothing else; the body is refused if it names anything
     * more, and the usecase's ordinary edit path does the write.
     */
    router.post(
      "/employee/:employee_id/onboarding-education",
      this.permissions.require(P.EMPLOYEE_CREATE),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          const employeeId = Number(req.params.employee_id);
          if (!Number.isInteger(employeeId) || employeeId <= 0) {
            res.json({ code: 422, msg: "employee_id must be a positive integer" });
            res.end();
            return;
          }
          const schema = Joi.object()
            .keys({
              qualification: Joi.string().allow("", null).optional(),
              additional_course: Joi.string().allow("", null).optional(),
              previous_experience: Joi.string().allow("", null).optional(),
            })
            .unknown(false);
          const isValid = Joi.validate(req.body, schema);
          if (isValid.error !== null) throw isValid.error;

          res.json(
            await this.usecase.saveOnboardingEducation(employeeId, req.body, {
              actorEmployeeId: this._actor(req),
            })
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /* -------------------------------------------------------------- edit */
    router.post("/employee/:employee_id/edit", this.permissions.require(P.EMPLOYEE_EDIT), this.branchScope.requireEmployeeInScope(), async (req, res) => {
      try {
        const employeeId = Number(req.params.employee_id);
        if (!Number.isInteger(employeeId) || employeeId <= 0) {
          res.json({ code: 422, msg: "employee_id must be a positive integer" });
          res.end();
          return;
        }
        // Every editable column, and nothing else. A body naming employee_id,
        // status or a lifecycle date is refused by the usecase with a message
        // pointing at the right action.
        const keys = {};
        for (const f of EDITABLE_FIELDS) keys[f] = Joi.any().optional();
        const isValid = Joi.validate(req.body, Joi.object().keys(keys).unknown(true));
        if (isValid.error !== null) throw isValid.error;

        // BRANCH-TRANSFER PROTECTION. The employee is already known to be in
        // the caller's branches (the router-level guard); this stops the same
        // caller moving them out. A body that does not name `store_id` is not
        // a transfer and is unaffected, and HR and administrators keep the
        // transfer capability they have today.
        const transfer = await this.branchScope.checkTargetBranch(req, req.body.store_id);
        if (!transfer.ok) {
          this.branchScope.refuse(res, transfer);
          res.end();
          return;
        }

        res.json(
          await this.usecase.editEmployee(employeeId, req.body, { actorEmployeeId: this._actor(req) })
        );
      } catch (err) {
        this._fail(res, err);
      }
      res.end();
    });

    /* ------------------------------------ attendance calculation type */
    /**
     * EMPLOYMENT DETAILS -> ATTENDANCE CALCULATION TYPE, effective-dated.
     *
     * The SAME guards as the Employment Details save above, in the same
     * order: `employee_edit` to write (`view_employees` to read), then the
     * employee branch scope, under the router-wide sensitive-field guards. A
     * caller who may not edit this employee's employment information cannot
     * reach the setting by this route either; no new permission key exists.
     *
     * It is a route of its own rather than a field on `/edit` because it is
     * not a column: a change APPENDS a dated history row, and the body must
     * say which date it applies from.
     */
    router.get(
      "/employee/:employee_id/attendance-calculation-mode",
      this.permissions.require(P.VIEW_EMPLOYEES),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          if (!this.attendanceMode) {
            res.json({ code: 503, msg: "Attendance calculation type is not available" });
          } else {
            res.json(await this.attendanceMode.getMode(Number(req.params.employee_id)));
          }
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    router.post(
      "/employee/:employee_id/attendance-calculation-mode",
      this.permissions.require(P.EMPLOYEE_EDIT),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          const employeeId = Number(req.params.employee_id);
          if (!Number.isInteger(employeeId) || employeeId <= 0) {
            res.json({ code: 422, msg: "employee_id must be a positive integer" });
            res.end();
            return;
          }
          const isValid = Joi.validate(
            req.body,
            Joi.object()
              .keys({
                calculation_mode: Joi.string().valid("SHIFT_BASED", "PRESENT_ABSENT_ONLY").required(),
                effective_from: Joi.string().regex(/^\d{4}-\d{2}-\d{2}$/).required(),
                note: Joi.string().allow("", null).max(255).optional(),
              })
              .unknown(false)
          );
          if (isValid.error !== null) throw isValid.error;
          if (!this.attendanceMode) {
            res.json({ code: 503, msg: "Attendance calculation type is not available" });
            res.end();
            return;
          }
          res.json(
            await this.attendanceMode.changeMode({
              employee_id: employeeId,
              calculation_mode: req.body.calculation_mode,
              effective_from: req.body.effective_from,
              note: req.body.note || "",
              actor_employee_id: this._actor(req),
            })
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /* ---------------------------------------------- attendance required */
    /**
     * Read is an ordinary employee-master read: anybody who may see the
     * profile may see whether the employee is exempt.
     */
    router.get(
      "/employee/:employee_id/attendance-required",
      this.permissions.require(P.VIEW_EMPLOYEES),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          res.json(await this.usecase.getAttendanceRequired(req.params.employee_id));
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /**
     * WRITE IS ADMINISTRATORS ONLY, enforced here and not merely hidden in
     * the web app. `requireAdmin` checks `user_type = 2` directly rather
     * than a permission key, because a key can be granted to a designation
     * and the requirement is that HR and Store Managers cannot change this.
     *
     * There is no other way in. The column is absent from `EDITABLE_FIELDS`,
     * so `POST /employee/:id/edit` answers "not an editable employee field";
     * and the legacy `/employee/updatedata` schema does not list it, so that
     * route 422s a body that names it.
     */
    router.post(
      "/employee/:employee_id/attendance-required",
      requireAdmin,
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          const isValid = Joi.validate(
            req.body,
            Joi.object().keys({ attendance_required: Joi.boolean().required() }).unknown(false)
          );
          if (isValid.error !== null) throw isValid.error;

          res.json(
            await this.usecase.setAttendanceRequired(
              req.params.employee_id,
              req.body.attendance_required === true || req.body.attendance_required === "true",
              { actorEmployeeId: this._actor(req) }
            )
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /* ----------------------------------- payroll eligible (salary N/A) */
    /**
     * Read is an ordinary employee-master read. WRITE IS ADMINISTRATORS ONLY,
     * enforced here with `requireAdmin` (user_type = 2), the same door as
     * Attendance Required: no grantable permission key can open it, and the
     * column is absent from `EDITABLE_FIELDS` and from the legacy update
     * schema, so there is no other way in.
     */
    router.get(
      "/employee/:employee_id/payroll-eligible",
      this.permissions.require(P.VIEW_EMPLOYEES),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          res.json(await this.usecase.getPayrollEligible(req.params.employee_id));
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    router.post(
      "/employee/:employee_id/payroll-eligible",
      requireAdmin,
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          const isValid = Joi.validate(
            req.body,
            Joi.object().keys({ payroll_eligible: Joi.boolean().required() }).unknown(false)
          );
          if (isValid.error !== null) throw isValid.error;

          res.json(
            await this.usecase.setPayrollEligible(
              req.params.employee_id,
              req.body.payroll_eligible === true || req.body.payroll_eligible === "true",
              {
                actorEmployeeId: this._actor(req),
                actorUserId: req.auth && Number.isInteger(Number(req.auth.userId)) && Number(req.auth.userId) > 0 ? Number(req.auth.userId) : null,
              }
            )
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /* ------------------------------------------------- location scope */
    /**
     * ALL LOCATIONS / ROAMING. Read is an ordinary employee-master read:
     * anybody who may see the profile may see whether this person's duty is
     * tied to one outlet.
     */
    router.get(
      "/employee/:employee_id/location-scope",
      this.permissions.require(P.VIEW_EMPLOYEES),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          res.json(await this.usecase.getWorksAllLocations(req.params.employee_id));
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /**
     * WRITE IS ADMINISTRATORS ONLY, enforced here and not merely hidden in
     * the web app, for the same reason `attendance-required` is:
     * `requireAdmin` checks `user_type = 2` directly rather than a permission
     * key, because a key can be granted to a designation and the requirement
     * is that HR and Store Managers cannot change who is counted into a
     * branch's staffing.
     *
     * There is no other way in. The column is absent from `EDITABLE_FIELDS`,
     * so `POST /employee/:id/edit` answers "not an editable employee field";
     * and the legacy `/employee/updatedata` schema does not list it, so that
     * route 422s a body that names it.
     */
    router.post(
      "/employee/:employee_id/location-scope",
      requireAdmin,
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          const isValid = Joi.validate(
            req.body,
            Joi.object().keys({ works_all_locations: Joi.boolean().required() }).unknown(false)
          );
          if (isValid.error !== null) throw isValid.error;

          res.json(
            await this.usecase.setWorksAllLocations(
              req.params.employee_id,
              req.body.works_all_locations === true || req.body.works_all_locations === "true",
              { actorEmployeeId: this._actor(req) }
            )
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /* ----------------------------------------------------- joining date */
    /**
     * Correcting a wrongly recorded joining date. `employee_edit`, the same
     * user-based right as the rest of the record - it is a correction to the
     * employee's own data, not a lifecycle transition. Kept off the generic
     * edit body because the usecase moves the current period's date with it.
     */
    router.post(
      "/employee/:employee_id/joining-date",
      this.permissions.require(P.EMPLOYEE_EDIT),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          const employeeId = Number(req.params.employee_id);
          if (!Number.isInteger(employeeId) || employeeId <= 0) {
            res.json({ code: 422, msg: "employee_id must be a positive integer" });
            res.end();
            return;
          }
          const isValid = Joi.validate(req.body, {
            date_of_joining: Joi.string().required(),
            correction_reason: Joi.string().allow("").allow(null).max(500).optional(),
          });
          if (isValid.error !== null) throw isValid.error;

          // HISTORICAL CORRECTION IS THE SERVER'S DECISION, from the caller's
          // own key - never from anything in the body. Without the key a date
          // older than the 30-day entry window is refused as for anyone else.
          const mayCorrectHistorically = await this.permissions.hasAll(
            req,
            P.EMPLOYEE_JOINING_DATE_HISTORICAL_CORRECTION
          );
          res.json(
            await this.usecase.correctJoiningDate(employeeId, req.body, {
              actorEmployeeId: this._actor(req),
              mayCorrectHistorically,
            })
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /* ------------------------------------------------------------ resign */
    router.post("/employee/:employee_id/resign", this.permissions.require(P.EMPLOYEE_RESIGN), this.branchScope.requireEmployeeInScope(), async (req, res) => {
      try {
        const employeeId = Number(req.params.employee_id);
        const schema = {
          resignation_date: Joi.string().required(),
          reason_type: Joi.string().allow("", null).optional(),
          reason: Joi.string().allow("", null).optional(),
        };
        const isValid = Joi.validate(req.body, schema);
        if (isValid.error !== null) throw isValid.error;

        res.json(
          await this.usecase.resignEmployee(employeeId, req.body, { actorEmployeeId: this._actor(req) })
        );
      } catch (err) {
        this._fail(res, err);
      }
      res.end();
    });

    /* ---------------------------------------------- resignation date */
    /**
     * Correcting a wrongly entered resignation date of an employee who has
     * already resigned. `employee_resign`: whoever may record a resignation
     * may correct its date. Refused when the salary of the month either date
     * touches is already processed - see the usecase.
     */
    router.post(
      "/employee/:employee_id/resignation-date",
      this.permissions.require(P.EMPLOYEE_RESIGN),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          const employeeId = Number(req.params.employee_id);
          if (!Number.isInteger(employeeId) || employeeId <= 0) {
            res.json({ code: 422, msg: "employee_id must be a positive integer" });
            res.end();
            return;
          }
          const isValid = Joi.validate(req.body, {
            resignation_date: Joi.string().required(),
            correction_reason: Joi.string().trim().max(500).required(),
          });
          if (isValid.error !== null) throw isValid.error;

          res.json(
            await this.usecase.correctResignationDate(employeeId, req.body, { actorEmployeeId: this._actor(req) })
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /* ------------------------------------------------------------ rejoin */
    router.post("/employee/:employee_id/rejoin", this.permissions.require(P.EMPLOYEE_REJOIN), this.branchScope.requireEmployeeInScope(), async (req, res) => {
      try {
        const employeeId = Number(req.params.employee_id);
        const schema = {
          date_of_joining: Joi.string().required(),
          previous_ended_on: Joi.string().allow("", null).optional(),
          // Needed only when the previous exit was assessed NO / CONDITIONAL
          // for rehire - decided in the usecase (utils/rehire_gate.js).
          rehire_exception_reason: Joi.string().trim().max(500).allow("", null).optional(),
        };
        const isValid = Joi.validate(req.body, schema);
        if (isValid.error !== null) throw isValid.error;

        res.json(
          await this.usecase.rejoinEmployee(employeeId, req.body, {
            actorEmployeeId: this._actor(req),
            canApproveRehireException: await this.permissions.has(req, P.APPROVE_REHIRE_EXCEPTION),
          })
        );
      } catch (err) {
        this._fail(res, err);
      }
      res.end();
    });

    /* --------------------------------------------------- lifecycle reads */
    router.get(
      "/employee/:employee_id/lifecycle",
      this.permissions.require(P.VIEW_EMPLOYEE_LIFECYCLE),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          res.json(await this.usecase.getLifecycleHistory(Number(req.params.employee_id)));
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /* ------------------------------------------- the branches I may filter */
    /**
     * THE OUTLETS THIS CALLER MAY FILTER EMPLOYEES BY.
     *
     * WHY THIS EXISTS AT ALL. The employee screens need a branch dropdown, and
     * the only list available was `GET /outlet/directory` - which is
     * DELIBERATELY company-wide and behind no permission, because a purchase
     * or accounts filter is meant to name every branch. Pointing an
     * employee screen at it meant a branch-scoped store manager was sent
     * every outlet in the company, id and name, and the browser then hid the
     * ones they may not use. That is not an authorization boundary: the
     * response had already crossed the wire, and the whole list was visible
     * in the network tab. This returns only what the caller may know about,
     * so there is nothing to hide.
     *
     * `/outlet/directory` IS LEFT EXACTLY AS IT IS. Narrowing it would break
     * the callers it was widened for, and those callers are not wrong -
     * "every branch" is the right answer for a purchase filter and the wrong
     * one for an employee filter. Two questions, two endpoints.
     *
     * IT IS THE SAME BRANCH SCOPE AS THE LIST AND THE SUMMARY, and not a
     * second one: `listFilters` with no requested filter IS the caller's
     * authorized branches. So this endpoint cannot disagree with the employee
     * list about which branches exist for this caller - they are computed by
     * the same middleware from the same employee record.
     *
     * IT IS THE SCOPE, NOT THE POPULATION. An authorized branch with no
     * employees in it is still returned, because it is still a branch this
     * caller may filter by and a dropdown that dropped it would be telling
     * them they have no such store. The answer therefore does not move when
     * employees are added, resigned, or filtered on screen.
     *
     * `view_employees` is the right, because this says which branches an
     * employee reader may narrow to and is useless to anybody who may not
     * read employees. It discloses an outlet id and an outlet name and
     * nothing else - the same two columns the public directory returns.
     */
    router.get("/employees/outlets", this.permissions.require(P.VIEW_EMPLOYEES), async (req, res) => {
      try {
        if (!this.outlets) {
          res.json({ code: 503, msg: "The outlet directory is not configured on this server" });
          res.end();
          return;
        }
        // No requested filter: this asks what the caller's scope IS.
        const scoped = await this.branchScope.listFilters(req, null);
        if (!scoped.ok) {
          this.branchScope.refuse(res, scoped);
          res.end();
          return;
        }

        const directory = await this.outlets.getDirectory();
        const rows = Array.isArray(directory) ? directory : [];

        // `null` is NO RESTRICTION - an all-branches caller - and `[]` is NO
        // AUTHORIZED BRANCH. Collapsing the two would hand a caller with no
        // branch the whole company, which is the exact inversion the branch
        // scope exists to prevent, so they are matched separately.
        if (scoped.store_ids === null) {
          res.json(rows);
          res.end();
          return;
        }
        const allowed = new Set(scoped.store_ids.map((id) => Number(id)));
        res.json(rows.filter((o) => allowed.has(Number(o.outlet_id))));
      } catch (err) {
        this._fail(res, err);
      }
      res.end();
    });

    /* ---------------------------------------------- the list status columns */
    /**
     * Aadhaar and bank status for a whole employee list, in one request.
     *
     * WHY IT IS GATED ON `view_employees` AND NOTHING ELSE. It shows exactly
     * the employees `GET /employee/employees` already shows the same caller -
     * the population comes from that very call - and it adds two badges to
     * them. It is a column on a list somebody can already see, so it is the
     * list's permission.
     *
     * It is deliberately NOT gated on `view_employee_sensitive`: knowing that
     * an employee's bank details are unverified is what HR needs in order to
     * chase them, and it discloses nothing about the account. Nothing here
     * is sensitive under B3 - there is no account number, no last four
     * digits, no IFSC, no Aadhaar digits, no fingerprint - so B3's
     * `filterResponse` has nothing to strip, which is the point.
     *
     * The same `store_ids` / `designation_ids` filters as the employee list,
     * so a filtered list asks for a filtered summary.
     */
    router.get("/employees/status-summary", this.permissions.require(P.VIEW_EMPLOYEES), async (req, res) => {
      try {
        if (!this.statusSummary) {
          res.json({ code: 503, msg: "The employee status summary is not configured on this server" });
          res.end();
          return;
        }
        const schema = {
          store_ids: Joi.array().items(Joi.number().required()).optional(),
          designation_ids: Joi.array().items(Joi.number().required()).optional(),
          // The same opt-in as `GET /employee/employees`, so Employee Master's
          // badges cover the resigned employees its list now returns.
          include_resigned: Joi.number().valid(0, 1).optional(),
        };
        const isValid = Joi.validate(req.query, schema);
        if (isValid.error !== null) throw isValid.error;

        // THE SAME BRANCH SCOPE AS THE LIST IT ANNOTATES. This shows badges for
        // exactly the employees `GET /employee/employees` shows the same
        // caller, so it has to be narrowed the same way - otherwise the badge
        // endpoint would disclose the existence, and the onboarding state, of
        // employees the list itself refuses to return.
        const scoped = await this.branchScope.listFilters(req, req.query.store_ids);
        if (!scoped.ok) {
          this.branchScope.refuse(res, scoped);
          res.end();
          return;
        }
        const filters =
          scoped.store_ids === null
            ? req.query
            : { ...req.query, store_ids: scoped.store_ids };

        // `pf_status` / `esi_status` may name NOT_APPLICABLE only for a caller
        // who is allowed to see the applicability columns themselves. Everyone
        // else is told COMPLETE for a recorded decision, which is the same
        // "outstanding or not" this endpoint has always disclosed. See the
        // usecase for why the choice is made here rather than by B3's
        // `filterResponse`, which has no sensitive key to strip.
        //
        // THE PAYMENT ROUTE IS THE SAME KIND OF DISCLOSURE, ON THE SAME KEY.
        // "This employee is paid in cash" is a value of `payment_type`, which
        // is sensitive under B3, so it is told to the same callers that may
        // see the applicability columns and to nobody else. One permission
        // read answers both questions - there is no new permission here, and
        // the two are deliberately not split: a caller who may see one of
        // these columns may see the other.
        const discloseSensitive = await this.permissions.has(req, P.VIEW_EMPLOYEE_SENSITIVE);
        // `filters`, NOT `req.query` - the branch-scoped filters computed
        // above. The disclosure flags decide WHICH COLUMNS a caller is told
        // about; the branch scope decides WHICH EMPLOYEES they may be told
        // about at all, and passing the raw query here would hand back badges
        // for employees the list itself refuses to return.
        res.json(
          await this.statusSummary.list(filters, {
            disclosePfEsiApplicability: discloseSensitive,
            disclosePaymentRoute: discloseSensitive,
            // Only when asked for: an absent flag must reach the usecase as
            // absent, so the Onboarding queue's call is exactly today's.
            ...(populationFromQuery(req.query.include_resigned) === DIRECTORY_POPULATION.INCLUDE_RESIGNED
              ? { population: DIRECTORY_POPULATION.INCLUDE_RESIGNED }
              : {}),
          })
        );
      } catch (err) {
        this._fail(res, err);
      }
      res.end();
    });

    /**
     * "Have we got this person already?" - for a create with no Aadhaar.
     *
     * ADVISORY. It writes nothing, blocks nothing and is not a precondition
     * of POST /employee; HR may review the answer and create anyway. Gated on
     * `employee_create` because it is part of that screen and it reads other
     * employees' names, contact numbers and dates of birth.
     */
    router.post("/employee/check-duplicate", this.permissions.require(P.EMPLOYEE_CREATE), async (req, res) => {
      try {
        const isValid = Joi.validate(req.body || {}, {
          employee_name: Joi.string().allow("", null).optional(),
          primary_contact_number: Joi.string().allow("", null).optional(),
          dob: Joi.string().allow("", null).optional(),
        });
        if (isValid.error !== null) throw isValid.error;

        // THE SEARCH STAYS COMPANY-WIDE; THE ANSWER IS SCOPED.
        //
        // A duplicate at another branch is the case this check exists to
        // catch - the person who left Moolakulam being onboarded again at
        // Kathirkamam - so narrowing the QUERY would make the screen say "no
        // duplicate found" when there is one.
        //
        // `visibleStoreIds` decides what may be described rather than what may
        // be searched: a match in the caller's branches comes back in full, and
        // one outside them is reduced to "Employee already exists. Please
        // contact HR." with no id, name, branch or designation attached.
        const scoped = await this.branchScope.listFilters(req, null);
        if (!scoped.ok) {
          this.branchScope.refuse(res, scoped);
          res.end();
          return;
        }

        res.json(
          await this.usecase.findPossibleDuplicates(req.body || {}, {
            visibleStoreIds: scoped.store_ids,
          })
        );
      } catch (err) {
        this._fail(res, err);
      }
      res.end();
    });

    /* ------------------------------------------------------------ Aadhaar */
    /**
     * Step 1: open a DigiLocker session. Returns the DigiLocker link the
     * employee opens to consent.
     *
     * Gated on `employee_create` at the route, and on `edit_employee_sensitive`
     * by B3 - the body carries `aadhaar_number`, which is a sensitive field,
     * so `guardWrite` refuses the request outright without that permission.
     * Two layers, neither of them new.
     */
    router.post("/aadhaar/initiate", this.permissions.require(P.EMPLOYEE_CREATE), async (req, res) => {
      try {
        if (!this.aadhaar) {
          res.json({ code: 503, msg: "Aadhaar verification is not configured on this server" });
          res.end();
          return;
        }
        const schema = {
          aadhaar_number: Joi.string().required(),
          consent_given: Joi.boolean().required(),
        };
        const isValid = Joi.validate(req.body, schema);
        if (isValid.error !== null) throw isValid.error;

        res.json(
          await this.aadhaar.initiate(req.body, {
            actorEmployeeId: this._actor(req),
            ip: getClientIp(req),
            redirectUrl: digilockerRedirectUrl(req),
          })
        );
      } catch (err) {
        this._fail(res, err);
      }
      res.end();
    });

    /**
     * THE ALTERNATIVE TO DIGILOCKER: verify by the Aadhaar Secure QR. One
     * call - the QR's UIDAI signature is checked on this server - ending in
     * the same verified session and the same decision as `/aadhaar/complete`.
     * Same keys as the DigiLocker pair: `employee_create`, and B3's
     * `guardWrite` on the `aadhaar_number` in the body.
     */
    router.post("/aadhaar/qr-verify", this.permissions.require(P.EMPLOYEE_CREATE), async (req, res) => {
      try {
        if (!this.aadhaar) {
          res.json({ code: 503, msg: "Aadhaar verification is not configured on this server" });
          res.end();
          return;
        }
        const isValid = Joi.validate(req.body, {
          aadhaar_number: Joi.string().required(),
          consent_given: Joi.boolean().required(),
          qr_data: Joi.string().max(20000).required(),
        });
        if (isValid.error !== null) throw isValid.error;

        res.json(
          await this.aadhaar.verifyQr(req.body, {
            actorEmployeeId: this._actor(req),
            ip: getClientIp(req),
          })
        );
      } catch (err) {
        this._fail(res, err);
      }
      res.end();
    });

    /**
     * Step 2: has the employee finished on DigiLocker? `status: "pending"`
     * until they have; then the verified demographics and the duplicate
     * decision. Safe to call repeatedly.
     */
    router.post("/aadhaar/complete", this.permissions.require(P.EMPLOYEE_CREATE), async (req, res) => {
      try {
        if (!this.aadhaar) {
          res.json({ code: 503, msg: "Aadhaar verification is not configured on this server" });
          res.end();
          return;
        }
        const schema = {
          verification_token: Joi.string().required(),
        };
        const isValid = Joi.validate(req.body, schema);
        if (isValid.error !== null) throw isValid.error;

        res.json(await this.aadhaar.complete(req.body, { actorEmployeeId: this._actor(req) }));
      } catch (err) {
        this._fail(res, err);
      }
      res.end();
    });

    /**
     * VERIFIED or PENDING, and the last four when there is one.
     *
     * Never 404: an employee with no Aadhaar is PENDING, not missing. That is
     * what lets C3 render one badge for every employee, including the 630 who
     * predate any of this, without special-casing an absence.
     */
    router.get(
      "/employee/:employee_id/aadhaar",
      // AADHAAR STATUS IS ITS OWN DECISION, not employment history's. This was
      // `view_employee_lifecycle`, which a store manager does not hold, so the
      // profile reported Aadhaar unavailable for employees they had onboarded
      // themselves. The branch scope beside it is unchanged and still decides
      // WHICH employees: the pair is the whole rule.
      this.permissions.require(P.VIEW_EMPLOYEE_AADHAAR),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          res.json(await this.usecase.getAadhaarStatus(Number(req.params.employee_id)));
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /**
     * Attach a verified Aadhaar to an employee who already exists - the other
     * half of "Skip for now". Same permanent employee_id; no employee is
     * created here, and an Aadhaar already held by somebody else is refused
     * with that employee's id rather than attached.
     */
    router.post(
      "/employee/:employee_id/aadhaar/attach",
      this.permissions.require(P.EMPLOYEE_EDIT),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          if (!this.aadhaar) {
            res.json({ code: 503, msg: "Aadhaar verification is not configured on this server" });
            res.end();
            return;
          }
          const isValid = Joi.validate(req.body || {}, {
            aadhaar_verification_id: Joi.number().integer().positive().required(),
          });
          if (isValid.error !== null) throw isValid.error;

          res.json(
            await this.usecase.attachAadhaar(Number(req.params.employee_id), req.body, {
              actorEmployeeId: this._actor(req),
            })
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /**
     * The full number, for PF and ESI filing.
     *
     * BOTH keys, not either: `view_employee_sensitive` is what B3 requires to
     * let an Aadhaar value through `filterResponse` at all, and
     * `view_aadhaar_full` is the additional, specific decision that this
     * caller may read all twelve digits rather than the last four. Requiring
     * only the second would mean B3 silently stripped the very field the
     * route exists to return - the two layers must agree, and `requireAll`
     * is how that is said.
     *
     * Every read is logged with who read it.
     */
    router.get(
      "/employee/:employee_id/aadhaar/full",
      this.permissions.requireAll(P.VIEW_EMPLOYEE_SENSITIVE, P.VIEW_AADHAAR_FULL),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          if (!this.aadhaar) {
            res.json({ code: 503, msg: "Aadhaar verification is not configured on this server" });
            res.end();
            return;
          }
          res.json(
            await this.aadhaar.revealFullNumber(Number(req.params.employee_id), {
              actorEmployeeId: this._actor(req),
            })
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /* --------------------------------------------------------------- bank */
    /**
     * Run a Penny-Less check against the account already on the employee.
     *
     * The account number is NOT accepted in the body: it is read from the
     * employee record inside the usecase, so a full account number never
     * needs to cross this boundary, and a verification can never be run
     * against details that were not saved.
     *
     * This is the ONLY route that calls the provider. Displaying an employee,
     * or polling the status endpoint below, never does.
     */
    router.post(
      "/employee/:employee_id/bank/verify",
      this.permissions.requireAll(P.VERIFY_EMPLOYEE_BANK, P.VIEW_EMPLOYEE_SENSITIVE),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          if (!this.bank) {
            res.json({ code: 503, msg: "Bank verification is not configured on this server" });
            res.end();
            return;
          }
          res.json(
            await this.bank.verify(Number(req.params.employee_id), { actorEmployeeId: this._actor(req) })
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /** The current status. Read-only, and never calls the provider. */
    router.get(
      "/employee/:employee_id/bank/verification",
      this.permissions.require(P.VIEW_EMPLOYEE_LIFECYCLE),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          if (!this.bank) {
            res.json({ code: 503, msg: "Bank verification is not configured on this server" });
            res.end();
            return;
          }
          res.json(await this.bank.getStatus(Number(req.params.employee_id)));
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /**
     * Accept a name the bank spelled differently. Its own permission, because
     * this is the one place a human overrides a check.
     */
    router.post(
      "/employee/:employee_id/bank/confirm-name",
      this.permissions.requireAll(P.CONFIRM_BANK_NAME_MISMATCH, P.VIEW_EMPLOYEE_SENSITIVE),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          if (!this.bank) {
            res.json({ code: 503, msg: "Bank verification is not configured on this server" });
            res.end();
            return;
          }
          const isValid = Joi.validate(req.body || {}, { note: Joi.string().allow("", null).optional() });
          if (isValid.error !== null) throw isValid.error;
          res.json(
            await this.bank.confirmNameMismatch(Number(req.params.employee_id), {
              actorEmployeeId: this._actor(req),
              note: (req.body || {}).note,
            })
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /**
     * REVIEW a bank name mismatch, and record what was decided.
     *
     * The action the profile offers where it used to say "this cannot be
     * confirmed by anybody" and then offer nothing. Both verdicts reach here -
     * a near-miss spelling and a flatly different name - because both are
     * things a business has to be able to resolve, and neither resolves
     * itself.
     *
     * The same permission pair as the older confirmation, deliberately.
     * `confirm_bank_name_mismatch` is already the key for "a human accepting
     * a name the bank did not agree with", it is granted to NOBODY by the C2
     * migration, and it therefore already means an administrator or whoever
     * an administrator has since granted it to. Minting a second key for the
     * same decision would only split an audit trail.
     *
     * `reason` is required for BOTH outcomes - see the usecase. Approving is
     * recorded as a bank-name-mismatch override; rejecting leaves the account
     * not payroll-ready, so a payout stays blocked either way until the
     * details are corrected and re-verified.
     */
    router.post(
      "/employee/:employee_id/bank/name-review",
      this.permissions.requireAll(P.CONFIRM_BANK_NAME_MISMATCH, P.VIEW_EMPLOYEE_SENSITIVE),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          if (!this.bank) {
            res.json({ code: 503, msg: "Bank verification is not configured on this server" });
            res.end();
            return;
          }
          const isValid = Joi.validate(req.body || {}, {
            decision: Joi.string().valid("APPROVE_SAME_PERSON", "REJECT_ACCOUNT").required(),
            reason: Joi.string().min(3).required(),
          });
          if (isValid.error !== null) throw isValid.error;

          res.json(
            await this.bank.reviewNameMismatch(Number(req.params.employee_id), {
              actorEmployeeId: this._actor(req),
              decision: (req.body || {}).decision,
              reason: (req.body || {}).reason,
            })
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /**
     * Allow two active employees to share one bank account.
     *
     * Its own key, held by nobody by default, so in practice this is an
     * administrator through the `user_type = 2` bypass. Deliberately out of
     * HR's reach: the normal resolution to a duplicate is that somebody typed
     * the wrong account, and the person who typed it should not be the person
     * who waves it through. A stated reason is required and audited.
     */
    router.post(
      "/employee/:employee_id/bank/override-duplicate",
      this.permissions.requireAll(P.OVERRIDE_DUPLICATE_BANK_ACCOUNT, P.VIEW_EMPLOYEE_SENSITIVE),
      this.branchScope.requireEmployeeInScope(),
      async (req, res) => {
        try {
          if (!this.bank) {
            res.json({ code: 503, msg: "Bank verification is not configured on this server" });
            res.end();
            return;
          }
          const isValid = Joi.validate(req.body || {}, { reason: Joi.string().min(3).required() });
          if (isValid.error !== null) throw isValid.error;

          res.json(
            await this.bank.overrideDuplicate(Number(req.params.employee_id), {
              actorEmployeeId: this._actor(req),
              reason: (req.body || {}).reason,
            })
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /**
     * Check ANY bank account, for the standalone "Check bank account" screen.
     *
     * Not under `/employee/:id`: it takes no employee and writes nothing to
     * the employee master. The account number travels in the BODY, never the
     * URL, so it cannot end up in an access log.
     *
     * Same permissions as an employee verification - it spends the same paid
     * Penny-Less call and returns the same sensitive answer - plus
     * `edit_employee_sensitive`, because `ifsc` in the body is a B3 sensitive
     * key and `guardWrite` would refuse the request without it anyway.
     */
    router.post(
      "/bank/check",
      this.permissions.requireAll(P.VERIFY_EMPLOYEE_BANK, P.VIEW_EMPLOYEE_SENSITIVE, P.EDIT_EMPLOYEE_SENSITIVE),
      async (req, res) => {
        try {
          if (!this.bank) {
            res.json({ code: 503, msg: "Bank verification is not configured on this server" });
            res.end();
            return;
          }
          const isValid = Joi.validate(req.body || {}, {
            account_number: Joi.string().required(),
            ifsc: Joi.string().required(),
            expected_name: Joi.string().allow("", null).optional(),
          });
          if (isValid.error !== null) throw isValid.error;

          const body = req.body || {};
          res.json(
            await this.bank.checkAccount(
              { accountNumber: body.account_number, ifsc: body.ifsc, expectedName: body.expected_name },
              { actorEmployeeId: this._actor(req) }
            )
          );
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    /**
     * Resolve an IFSC to its bank and branch name, for the Bank Details form.
     *
     * NOT a verification, and deliberately not under `/employee/:id`: it takes
     * no employee, spends no Penny-Less check and writes nothing to the
     * employee master. It answers a question about a branch code, from a
     * local cache where possible.
     *
     * THE PERMISSION IS THE ONE THAT MAY ENTER BANK DETAILS, and both halves
     * are load-bearing:
     *
     *   `edit_employee_sensitive`  this exists to help fill in a form only
     *                              these users can submit. Anything looser
     *                              would be an endpoint that spends provider
     *                              money for anyone who is merely signed in.
     *   `view_employee_sensitive`  because `ifsc` and `bank_name` are B3
     *                              sensitive keys, and `filterResponse` on
     *                              this router STRIPS them from any response
     *                              to a caller without it. Requiring the key
     *                              is the difference between a clear refusal
     *                              and a 200 that silently arrives with the
     *                              two fields missing.
     *
     * No new permission is introduced.
     */
    router.get(
      "/bank/ifsc/:ifsc",
      this.permissions.requireAll(P.EDIT_EMPLOYEE_SENSITIVE, P.VIEW_EMPLOYEE_SENSITIVE),
      async (req, res) => {
        try {
          if (!this.ifsc) {
            res.json({ code: 503, msg: "Bank lookup is not configured on this server" });
            res.end();
            return;
          }
          res.json(await this.ifsc.lookup(req.params.ifsc));
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    router.get("/lifecycle/review", this.permissions.require(P.VIEW_EMPLOYEE_LIFECYCLE), async (req, res) => {
      try {
        const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
        const offset = Math.max(Number(req.query.offset) || 0, 0);
        const scoped = await this.branchScope.listFilters(req, null);
        if (!scoped.ok) {
          this.branchScope.refuse(res, scoped);
          res.end();
          return;
        }
        res.json(
          await this.usecase.getReviewList({ limit, offset, storeIds: scoped.store_ids })
        );
      } catch (err) {
        this._fail(res, err);
      }
      res.end();
    });
  }

  getRouter() {
    return router;
  }
}

module.exports = (
  employeeMasterUsecase,
  permissions,
  sensitive,
  aadhaarUsecase,
  bankUsecase,
  statusSummaryUsecase,
  ifscLookupUsecase,
  branchScope,
  outletUsecase,
  attendanceModeUsecase
) =>
  new EmployeeMasterRoutes(
    employeeMasterUsecase,
    permissions,
    sensitive,
    aadhaarUsecase,
    bankUsecase,
    statusSummaryUsecase,
    ifscLookupUsecase,
    branchScope,
    outletUsecase,
    attendanceModeUsecase
  );
