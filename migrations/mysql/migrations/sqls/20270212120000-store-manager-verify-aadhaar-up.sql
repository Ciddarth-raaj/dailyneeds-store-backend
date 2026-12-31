-- STORE MANAGERS MAY VERIFY AN EXISTING EMPLOYEE'S AADHAAR.
--
-- `verify_employee_aadhaar` (20261010120000) was granted to HR Executive only,
-- and left for an administrator to tick for Store Manager. The business has
-- now decided: Store Managers clear their own branch's Aadhaar backlog from
-- the employee profile ("Verify now").
--
-- What the key still does NOT give: other branches (the employee branch scope
-- still applies), an already VERIFIED Aadhaar (refused, 409), the full number
-- (`view_aadhaar_full`, granted to nobody), or any salary/bank/PAN/PF/ESI write.
-- Attaching the result still needs `employee_edit`.
--
-- Matched by the designation's name, 'STORE MANAGER' (case and surrounding
-- spaces ignored), as the HR Executive grants are. A row that exists but is
-- INACTIVE is left alone: an administrator switched it off on purpose.
-- Taking it back later is one untick on the Designation rights screen.
--
-- Additive and idempotent.
INSERT INTO `permissions` (`permission_key`, `designation_id`, `is_active`)
  SELECT 'verify_employee_aadhaar', d.`designation_id`, TRUE
    FROM `designation` d
   WHERE UPPER(TRIM(d.`designation_name`)) = 'STORE MANAGER'
     AND NOT EXISTS (
       SELECT 1 FROM `permissions` p
        WHERE p.`permission_key` = 'verify_employee_aadhaar'
          AND p.`designation_id` = d.`designation_id` );
