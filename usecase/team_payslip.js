const { readFrozenSnapshot, payslipFilename } = require("../utils/payslip_snapshot");
const { managerCopy } = require("../utils/team_payslip_copy");
const { monthLabel, MAX_PAYSLIP_EXPORT_BATCH } = require("../constants/payslip");
const printView = require("./payslip_print_view");

/**
 * TEAM PAYSLIPS - a reporting manager reads the published payslips of their
 * DIRECT reports (`repository/team_payslip.js` says who that is).
 *
 * THE MANAGER IS ALWAYS THE CALLER. `managerEmployeeId` comes from the
 * verified login (`req.auth.employeeId`) and never from the request, so no
 * parameter can make one manager read another manager's team.
 *
 * EVERY DETAIL READ RE-CHECKS THE RELATIONSHIP. Somebody who reported to you
 * last month and has since been remapped is a 404 now - indistinguishable
 * from somebody who never did, or a payslip that does not exist.
 *
 * WHAT IS RETURNED IS THE MANAGER'S COPY (`utils/team_payslip_copy.js`),
 * never the full snapshot - on screen AND in the downloaded PDF, which is
 * rendered from that copy, so it has no bank, PAN, PF, ESI, advance or CTC
 * detail either. Every open and every download is logged; a failure to log
 * refuses the read rather than handing over a payslip nobody recorded.
 */
class NotFoundError extends Error {
  constructor(message = "Payslip not found") {
    super(message);
    this.name = "NotFoundError";
  }
}

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
}

const positiveInt = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

function period(year, month) {
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || y < 2000 || y > 2100 || !Number.isInteger(m) || m < 1 || m > 12) {
    throw new ValidationError("year and month must name a valid month");
  }
  return { year: y, month: m };
}

class TeamPayslipUsecase {
  constructor({ teamRepo, payslipRepo = null, renderPdfs = null }) {
    if (!teamRepo) throw new Error("usecase/team_payslip: the team payslip repository is required");
    this.teamRepo = teamRepo;
    this.payslipRepo = payslipRepo;
    this.renderPdfs = renderPdfs;
  }

  _manager(managerEmployeeId) {
    const id = positiveInt(managerEmployeeId);
    if (!id) {
      // A system / service account has no employee and therefore no team.
      throw new NotFoundError("This login is not linked to an employee, so it has no team");
    }
    return id;
  }

  /** The direct reports for a month and whether each payslip is published. No figures. */
  async list({ managerEmployeeId, year, month }) {
    const manager = this._manager(managerEmployeeId);
    const p = period(year, month);
    const rows = await this.teamRepo.listDirectReports({ managerEmployeeId: manager, ...p });
    return {
      code: 200,
      period_year: p.year,
      period_month: p.month,
      label: monthLabel(p.year, p.month),
      employees: rows.map((r) => ({
        employee_id: Number(r.employee_id),
        employee_name: r.employee_name,
        designation_name: r.designation_name || null,
        department_name: r.department_name || null,
        store_name: r.store_name || null,
        active: Number(r.status) === 1,
        published: r.payslip_id !== null && r.payslip_id !== undefined,
        document_type: r.document_type || null,
        published_at: r.published_at || null,
      })),
    };
  }

  /**
   * The manager's copy of ONE direct report's published month, or null when
   * this person does not report to the manager (or is the manager) or the
   * month is not published. The integrity hash is checked before anything is
   * used; an exit month reads as the F&F exactly as it does for the employee
   * and for payroll.
   */
  async _copyFor(manager, employee, p) {
    if (employee === manager) return null;
    const reports = await this.teamRepo.isDirectReport({ managerEmployeeId: manager, employeeId: employee });
    if (!reports) return null;
    const row = await this.teamRepo.getPublishedForMonth({ employeeId: employee, ...p });
    if (!row) return null;
    const snapshot = await printView(this.payslipRepo)(readFrozenSnapshot(row.snapshot_json, row.snapshot_sha256));
    return { row, copy: managerCopy(snapshot) };
  }

  _log(action, { row, employee, manager, p, viewerUserId, clientIp }) {
    return this.teamRepo.logView({
      payslipId: Number(row.payslip_id),
      employeeId: employee,
      viewerEmployeeId: manager,
      viewerUserId: positiveInt(viewerUserId),
      ...p,
      clientIp: clientIp ? String(clientIp).slice(0, 64) : null,
      action,
    });
  }

  /** One direct report's payslip for a month, as the manager's copy. Logged. */
  async detail({ managerEmployeeId, employeeId, year, month, viewerUserId = null, clientIp = null }) {
    const manager = this._manager(managerEmployeeId);
    const employee = positiveInt(employeeId);
    if (!employee) throw new ValidationError("employee_id must be a positive integer");
    const p = period(year, month);

    const found = await this._copyFor(manager, employee, p);
    if (!found) throw new NotFoundError("This payslip is not available");

    await this._log("VIEW", { row: found.row, employee, manager, p, viewerUserId, clientIp });

    return {
      code: 200,
      period_year: p.year,
      period_month: p.month,
      employee_id: employee,
      published_at: found.row.published_at || null,
      payslip: found.copy,
    };
  }

  /**
   * DOWNLOAD - the manager's copy of one or several direct reports' payslips
   * for a month, as PDFs (base64), at most MAX_PAYSLIP_EXPORT_BATCH per call;
   * the screen asks batch after batch and zips them. An id that does not
   * report to the caller, or whose month is not published, is SKIPPED and
   * named - never rendered. Each PDF handed over is logged as a DOWNLOAD.
   */
  async download({ managerEmployeeId, employeeIds, year, month, viewerUserId = null, clientIp = null }) {
    const manager = this._manager(managerEmployeeId);
    const p = period(year, month);
    if (!Array.isArray(employeeIds) || employeeIds.length === 0) {
      throw new ValidationError("employee_ids must list at least one employee");
    }
    const ids = [...new Set(employeeIds.map(positiveInt))];
    if (ids.some((id) => id === null)) throw new ValidationError("employee_ids must be positive integers");
    if (ids.length > MAX_PAYSLIP_EXPORT_BATCH) {
      throw new ValidationError(`At most ${MAX_PAYSLIP_EXPORT_BATCH} payslips per request`);
    }
    if (typeof this.renderPdfs !== "function") throw new Error("Payslip PDFs are not configured on this server");

    const found = [];
    const skipped = [];
    for (const employee of ids) {
      // eslint-disable-next-line no-await-in-loop
      const one = await this._copyFor(manager, employee, p);
      if (one) found.push({ employee, ...one });
      else skipped.push({ employee_id: employee, reason: "NOT_AVAILABLE" });
    }

    const pdfs = found.length ? await this.renderPdfs(found.map((f) => f.copy)) : [];
    for (const f of found) {
      // eslint-disable-next-line no-await-in-loop
      await this._log("DOWNLOAD", { row: f.row, employee: f.employee, manager, p, viewerUserId, clientIp });
    }

    return {
      code: 200,
      period_year: p.year,
      period_month: p.month,
      files: found.map((f, i) => ({
        employee_id: f.employee,
        file_name: payslipFilename(f.copy),
        pdf_base64: Buffer.from(pdfs[i]).toString("base64"),
      })),
      skipped,
    };
  }
}

module.exports = (deps) => new TeamPayslipUsecase(deps);
module.exports.TeamPayslipUsecase = TeamPayslipUsecase;
module.exports.NotFoundError = NotFoundError;
module.exports.ValidationError = ValidationError;
