-- Removes the key and any grant of it made since. No Aadhaar record is touched.
DELETE FROM `permissions` WHERE `permission_key` = 'approve_aadhaar_manually';
DELETE FROM `all_permissions` WHERE `permission_key` = 'approve_aadhaar_manually';
