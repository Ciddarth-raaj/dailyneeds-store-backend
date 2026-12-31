const express = require("express");
const Joi = require("@hapi/joi");
const P = require("../constants/hr_permissions");
const respondError = require("../utils/http");
const { getClientIp } = require("../utils/ip");
const { MAX_PAYSLIP_EXPORT_BATCH } = require("../constants/payslip");

/**
 * TEAM PAYSLIPS - a reporting manager's read of their direct reports'
 * published payslips.
 *
 *   GET  /team/payslips?year=&month=                     who reports to me, published or not
 *   GET  /team/payslips/detail?employee_id=&year=&month= one of them (logged)
 *   POST /team/payslips/download                         PDFs of one or several (logged)
 *
 * TWO GATES. `view_team_payslips` opens the screen; WHOSE payslips it shows
 * is the approver setup's First Level approver, re-checked on every read in
 * `usecase/team_payslip.js`. The manager is the caller's own verified
 * employee (`req.auth.employeeId`): there is no manager field anywhere in a
 * query, and Joi refuses unknown keys.
 *
 * READ ONLY. Download is a POST only because it carries a list of
 * employees; it writes nothing but the download log. The PDF is rendered
 * from the same stripped manager's copy the screen shows - never from the
 * full snapshot - so it carries no bank, PAN, PF, ESI, advance or CTC detail.
 * At most MAX_PAYSLIP_EXPORT_BATCH per request; the screen batches and zips.
 * Responses are `no-store` so a shared counter PC does not keep them.
 */
class TeamPayslipRoutes {
  constructor(usecase, permissions) {
    if (!usecase) throw new Error("routes/team_payslip: the usecase is required");
    if (!permissions) throw new Error("routes/team_payslip: permissions are required");
    this.usecase = usecase;
    this.permissions = permissions;
    this.router = express.Router();
    this.init();
  }

  static _fail(res, err) {
    if (err && err.name === "NotFoundError") {
      res.status(404).json({ code: 404, msg: err.message || "Payslip not found" });
      return;
    }
    if (err && err.name === "PayslipSnapshotError") {
      res.status(409).json({ code: 409, msg: err.message, error: err.code });
      return;
    }
    respondError(res, err);
  }

  static _manager(req) {
    return req.auth ? req.auth.employeeId : null;
  }

  init() {
    const month = {
      year: Joi.number().integer().min(2000).max(2100).required(),
      month: Joi.number().integer().min(1).max(12).required(),
    };
    const noStore = (res) => res.set("Cache-Control", "no-store, private, max-age=0");

    this.router.get("/team/payslips", this.permissions.require(P.VIEW_TEAM_PAYSLIPS), async (req, res) => {
      try {
        const isValid = Joi.validate(req.query || {}, Joi.object().keys(month).unknown(false));
        if (isValid.error !== null) throw isValid.error;
        noStore(res);
        res.json(
          await this.usecase.list({
            managerEmployeeId: TeamPayslipRoutes._manager(req),
            year: Number(req.query.year),
            month: Number(req.query.month),
          })
        );
      } catch (err) {
        TeamPayslipRoutes._fail(res, err);
      }
    });

    this.router.get("/team/payslips/detail", this.permissions.require(P.VIEW_TEAM_PAYSLIPS), async (req, res) => {
      try {
        const isValid = Joi.validate(
          req.query || {},
          Joi.object()
            .keys({ ...month, employee_id: Joi.number().integer().positive().required() })
            .unknown(false)
        );
        if (isValid.error !== null) throw isValid.error;
        noStore(res);
        res.json(
          await this.usecase.detail({
            managerEmployeeId: TeamPayslipRoutes._manager(req),
            employeeId: Number(req.query.employee_id),
            year: Number(req.query.year),
            month: Number(req.query.month),
            viewerUserId: req.auth ? req.auth.userId : null,
            clientIp: getClientIp(req),
          })
        );
      } catch (err) {
        TeamPayslipRoutes._fail(res, err);
      }
    });
    this.router.post("/team/payslips/download", this.permissions.require(P.VIEW_TEAM_PAYSLIPS), async (req, res) => {
      try {
        const isValid = Joi.validate(
          req.body || {},
          Joi.object()
            .keys({
              ...month,
              employee_ids: Joi.array()
                .items(Joi.number().integer().positive())
                .min(1)
                .max(MAX_PAYSLIP_EXPORT_BATCH)
                .required(),
            })
            .unknown(false)
        );
        if (isValid.error !== null) throw isValid.error;
        noStore(res);
        res.json(
          await this.usecase.download({
            managerEmployeeId: TeamPayslipRoutes._manager(req),
            employeeIds: req.body.employee_ids.map(Number),
            year: Number(req.body.year),
            month: Number(req.body.month),
            viewerUserId: req.auth ? req.auth.userId : null,
            clientIp: getClientIp(req),
          })
        );
      } catch (err) {
        TeamPayslipRoutes._fail(res, err);
      }
    });
  }

  getRouter() {
    return this.router;
  }
}

module.exports = (usecase, permissions) => new TeamPayslipRoutes(usecase, permissions);
module.exports.TeamPayslipRoutes = TeamPayslipRoutes;
