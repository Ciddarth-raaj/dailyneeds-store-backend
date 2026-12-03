-- =====================================================================
-- Team Payslips: download. A reporting manager may download their direct
-- reports' payslips (the same stripped manager's copy, as PDF), one or
-- several at once.
--
-- The view log now says which it was: VIEW (opened on screen) or DOWNLOAD
-- (a PDF was generated for the manager). Every row that exists today was a
-- view, which is exactly what the default records for it. No row is
-- rewritten and no permission changes: downloading takes the same
-- `view_team_payslips` key as viewing.
-- =====================================================================
ALTER TABLE `team_payslip_view_log`
  ADD COLUMN `action` ENUM('VIEW','DOWNLOAD') NOT NULL DEFAULT 'VIEW'
    COMMENT 'VIEW = opened on screen, DOWNLOAD = PDF generated'
  AFTER `period_month`;
