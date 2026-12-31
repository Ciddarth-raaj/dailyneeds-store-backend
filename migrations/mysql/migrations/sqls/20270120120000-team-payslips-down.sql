-- Reverses 20270120120000-team-payslips. Dropping the view log loses the
-- record of which manager opened which payslip; no payslip is touched.
DROP TABLE IF EXISTS `team_payslip_view_log`;
DELETE FROM `permissions` WHERE `permission_key` = 'view_team_payslips';
DELETE FROM `all_permissions` WHERE `permission_key` = 'view_team_payslips';
