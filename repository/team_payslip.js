const logger = require("../utils/logger");
const { PUBLISHED_JOIN } = require("./payrun_payslip");

/**
 * TEAM PAYSLIPS - the reads behind a reporting manager's screen.
 *
 * THE REPORTING MANAGER IS THE FIRST LEVEL APPROVER of the employee's ACTIVE
 * `attendance_approver_setup` row. Only that column is read: the Second Level
 * and the Final approver are never treated as the reporting manager, and
 * only DIRECT reports are returned - nothing walks further down the chain.
 * Somebody mapped as their own first approver is excluded from their own
 * team (they read their own payslip on Telegram).
 *
 * ONLY PUBLISHED PAYSLIPS. A payslip is a row here only while it is ACTIVE
 * and its calculation is still APPROVED_LOCKED and published - the same
 * `PUBLISHED_JOIN` the employee's own Mini App uses. An unpublished or
 * archived month is simply not there.
 *
 * NO SALARY FIGURE IS SELECTED by the list, and none is logged anywhere.
 */
class TeamPayslipRepository {
  constructor(db) {
    this.db = db;
  }

  _q(code, sql, params) {
    return new Promise((resolve, reject) => {
      this.db.query(sql, params, (err, rows) => {
        if (err) {
          logger.Log({
            level: logger.LEVEL.ERROR,
            component: "REPOSITORY.TEAM_PAYSLIP",
            code: `REPOSITORY.TEAM_PAYSLIP.${code}`,
            description: err.toString(),
            category: "",
            ref: {},
          });
          reject(err);
          return;
        }
        resolve(rows || []);
      });
    });
  }

  /**
   * The manager's direct reports with whether the month is published for
   * each. Active employees are always listed; a leaver only when they have a
   * published payslip (their final month) for the month asked.
   */
  async listDirectReports({ managerEmployeeId, year, month }) {
    return this._q(
      "LIST-DIRECT-REPORTS",
      `SELECT ne.employee_id, ne.employee_name, ne.status,
              o.outlet_name AS store_name, d.designation_name, dp.department_name,
              pp.payslip_id, pp.document_type,
              DATE_FORMAT(pp.published_at, '%Y-%m-%d %H:%i:%s') AS published_at
         FROM attendance_approver_setup s
         JOIN new_employee ne ON ne.employee_id = s.employee_id
         LEFT JOIN outlets o ON o.outlet_id = ne.store_id
         LEFT JOIN designation d ON d.designation_id = ne.designation_id
         LEFT JOIN department dp ON dp.department_id = ne.department_id
         LEFT JOIN (
               SELECT p.payslip_id, p.employee_id, p.document_type, p.published_at
                 FROM payrun_payslip p ${PUBLISHED_JOIN}
                WHERE p.period_year = ? AND p.period_month = ? AND p.status = 'ACTIVE'
              ) pp ON pp.employee_id = ne.employee_id
        WHERE s.is_active = 1
          AND s.first_level_approver_employee_id = ?
          AND s.employee_id <> ?
          AND (ne.status = 1 OR pp.payslip_id IS NOT NULL)
        ORDER BY ne.employee_name, ne.employee_id`,
      [year, month, managerEmployeeId, managerEmployeeId]
    );
  }

  /** True only when `employeeId` reports DIRECTLY to `managerEmployeeId` right now. */
  async isDirectReport({ managerEmployeeId, employeeId }) {
    const rows = await this._q(
      "IS-DIRECT-REPORT",
      `SELECT 1 AS ok
         FROM attendance_approver_setup
        WHERE employee_id = ?
          AND first_level_approver_employee_id = ?
          AND is_active = 1
          AND employee_id <> ?
        LIMIT 1`,
      [employeeId, managerEmployeeId, managerEmployeeId]
    );
    return rows.length === 1;
  }

  /** The employee's ACTIVE, PUBLISHED payslip for one month, or null. */
  async getPublishedForMonth({ employeeId, year, month }) {
    const rows = await this._q(
      "GET-PUBLISHED-FOR-MONTH",
      `SELECT p.payslip_id, p.employee_id, p.period_year, p.period_month, p.payslip_version,
              p.document_type, p.snapshot_json, p.snapshot_sha256,
              DATE_FORMAT(p.published_at, '%Y-%m-%d %H:%i:%s') AS published_at
         FROM payrun_payslip p ${PUBLISHED_JOIN}
        WHERE p.employee_id = ? AND p.period_year = ? AND p.period_month = ? AND p.status = 'ACTIVE'`,
      [employeeId, year, month]
    );
    return rows.length === 0 ? null : rows[0];
  }

  /**
   * Append-only: who opened or downloaded whose payslip. No figure is
   * written. `action` is VIEW (on screen) or DOWNLOAD (a PDF was generated).
   */
  async logView({ payslipId, employeeId, viewerEmployeeId, viewerUserId, year, month, clientIp, action = "VIEW" }) {
    await this._q(
      "LOG-VIEW",
      `INSERT INTO team_payslip_view_log
         (payslip_id, employee_id, viewer_employee_id, viewer_user_id, period_year, period_month, action, client_ip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [payslipId, employeeId, viewerEmployeeId, viewerUserId, year, month, action === "DOWNLOAD" ? "DOWNLOAD" : "VIEW", clientIp]
    );
  }
}

module.exports = (db) => new TeamPayslipRepository(db);
module.exports.TeamPayslipRepository = TeamPayslipRepository;
