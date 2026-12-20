DROP TABLE IF EXISTS `expiry_barcode`;
DROP TABLE IF EXISTS `ai_call_log`;
DROP TABLE IF EXISTS `expiry_log`;
DELETE FROM `permissions` WHERE `permission_key` IN ('view_expiry_log', 'add_expiry_log', 'manage_expiry_log');
DELETE FROM `all_permissions` WHERE `permission_key` IN ('view_expiry_log', 'add_expiry_log', 'manage_expiry_log');
