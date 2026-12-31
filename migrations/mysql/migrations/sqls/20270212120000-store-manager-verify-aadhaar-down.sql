-- Removes `verify_employee_aadhaar` from the Store Manager designation only.
-- HR Executive and every other grant are untouched.
DELETE p FROM `permissions` p
  JOIN `designation` d ON d.`designation_id` = p.`designation_id`
 WHERE p.`permission_key` = 'verify_employee_aadhaar'
   AND UPPER(TRIM(d.`designation_name`)) = 'STORE MANAGER';
