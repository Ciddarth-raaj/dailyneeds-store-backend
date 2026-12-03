-- =====================================================================
-- Team Payslips: a reporting manager reads the published payslips of the
-- people who report to them.
--
-- THE REPORTING MANAGER IS NOT A NEW COLUMN. It is the FIRST LEVEL approver
-- of the employee's active `attendance_approver_setup` row, which HR already
-- maintains on the Attendance Approver Setup screen. Nothing in that table is
-- changed here.
--
-- ADDITIVE ONLY: one permission key granted to NOBODY, and one append-only
-- view log. No existing table, column or row is touched.
-- =====================================================================

-- ========================================================== permission ====
--   view_team_payslips   the Team Payslips screen and its two GET routes.
--                        Whose payslips it shows is decided per request from
--                        the approver setup.                        NOBODY
INSERT INTO `all_permissions` (`permission_key`)
  SELECT 'view_team_payslips' FROM DUAL
   WHERE NOT EXISTS (SELECT 1 FROM `all_permissions`
                      WHERE `permission_key` = 'view_team_payslips');

-- ============================================ the view log, append-only ====
-- One row every time a manager opens a team member's payslip: who opened
-- whose payslip, which version, when and from where. The application only
-- INSERTs here; nothing updates or deletes a row. No salary figure is stored.
CREATE TABLE IF NOT EXISTS `team_payslip_view_log` (
  `team_payslip_view_log_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `payslip_id` BIGINT UNSIGNED NOT NULL COMMENT 'payrun_payslip.payslip_id that was shown',
  `employee_id` INT NOT NULL COMMENT 'whose payslip it is',
  `viewer_employee_id` INT NOT NULL COMMENT 'the reporting manager who opened it',
  `viewer_user_id` INT NULL COMMENT 'the login it was opened from',
  `period_year` SMALLINT NOT NULL,
  `period_month` TINYINT NOT NULL,
  `client_ip` VARCHAR(64) NULL,
  `viewed_at` TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`team_payslip_view_log_id`),
  KEY `idx_tpvl_viewer` (`viewer_employee_id`, `viewed_at`),
  KEY `idx_tpvl_employee` (`employee_id`, `viewed_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
