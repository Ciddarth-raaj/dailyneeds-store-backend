-- Reverses 20270121120000-team-payslip-download. The log keeps every row but
-- no longer says which ones were downloads.
ALTER TABLE `team_payslip_view_log` DROP COLUMN `action`;
