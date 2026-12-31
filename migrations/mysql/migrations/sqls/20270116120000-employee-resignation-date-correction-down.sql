-- Removes the key and any grant of it made since. Corrections already
-- recorded keep their lifecycle events; nothing else is touched.
DELETE FROM `permissions` WHERE `permission_key` = 'employee_resignation_date_correction';
DELETE FROM `all_permissions` WHERE `permission_key` = 'employee_resignation_date_correction';
