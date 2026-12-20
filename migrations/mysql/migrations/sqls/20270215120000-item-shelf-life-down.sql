DROP TABLE IF EXISTS `item_shelf_life`;
DELETE FROM `permissions` WHERE `permission_key` IN ('view_shelf_life', 'add_shelf_life');
DELETE FROM `all_permissions` WHERE `permission_key` IN ('view_shelf_life', 'add_shelf_life');
