-- =====================================================================
-- Resignation-date correction: the permission key, and nothing else.
--
-- Correcting a wrongly entered resignation date is an HR task, so it has its
-- own key rather than riding on `employee_resign`. It is DECLARED here and
-- granted to NOBODY: administrators hold it through the user_type 2 bypass,
-- and HR's designation gets it when it is granted on the Designation screen.
-- =====================================================================
INSERT INTO `all_permissions` (`permission_key`)
  SELECT 'employee_resignation_date_correction' FROM DUAL
   WHERE NOT EXISTS (SELECT 1 FROM `all_permissions`
                      WHERE `permission_key` = 'employee_resignation_date_correction');
