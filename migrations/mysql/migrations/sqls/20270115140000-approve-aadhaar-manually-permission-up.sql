-- =====================================================================
-- Employee Master -> Aadhaar: Approve Aadhaar Manually.
--
-- When an Aadhaar's QR cannot be read, HR checks the original by hand and
-- approves it. The permission key, and nothing else. DECLARED here and
-- granted to NOBODY: administrators hold it through the user_type 2
-- bypass, and a designation gets it only when somebody ticks it on the
-- Designation screen.
-- =====================================================================
INSERT INTO `all_permissions` (`permission_key`)
  SELECT 'approve_aadhaar_manually' FROM DUAL
   WHERE NOT EXISTS (SELECT 1 FROM `all_permissions`
                      WHERE `permission_key` = 'approve_aadhaar_manually');
