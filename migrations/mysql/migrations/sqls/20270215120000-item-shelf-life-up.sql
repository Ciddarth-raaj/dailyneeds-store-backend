-- Shelf life capture: staff scan a pack and record its shelf life. Packs
-- print either "best before N days / months" (source best_before) or both
-- the MFG and expiry dates (source dates: shelf life = expiry - MFG, and
-- the two dates are kept). One current value per item, company-wide. The
-- item master is only read.

INSERT INTO `all_permissions` (`permission_key`)
  SELECT 'view_shelf_life' FROM DUAL
   WHERE NOT EXISTS (SELECT 1 FROM `all_permissions` WHERE `permission_key` = 'view_shelf_life');
INSERT INTO `all_permissions` (`permission_key`)
  SELECT 'add_shelf_life' FROM DUAL
   WHERE NOT EXISTS (SELECT 1 FROM `all_permissions` WHERE `permission_key` = 'add_shelf_life');

CREATE TABLE `item_shelf_life` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  -- NULL = not in the item master; then item_name is what staff typed.
  `item_code` INT NULL,
  `item_name` VARCHAR(200) NOT NULL COMMENT 'snapshot at capture',
  `capture_mode` ENUM('barcode','manual') NOT NULL,
  `scanned_barcode` VARCHAR(32) NULL,
  `source` ENUM('best_before','dates') NOT NULL,
  `shelf_life_value` INT NOT NULL COMMENT 'as printed, or worked out from the dates',
  `shelf_life_unit` ENUM('days','months','years') NOT NULL,
  `shelf_life_days` INT NOT NULL COMMENT 'months = 30 days, years = 365',
  -- source = dates: what was printed. Month-only labels: MFG the 1st, expiry the last day.
  `date_precision` ENUM('day','month') NULL,
  `mfg_date` DATE NULL,
  `expiry_date` DATE NULL,
  `outlet_id` INT NULL COMMENT 'where it was captured',
  `created_by` INT NULL COMMENT 'new_employee.employee_id',
  `updated_by` INT NULL COMMENT 'new_employee.employee_id',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_item_shelf_life_item` (`item_code`),
  KEY `idx_item_shelf_life_name` (`item_name`),
  CONSTRAINT `fk_item_shelf_life_item` FOREIGN KEY (`item_code`) REFERENCES `product_table` (`product_id`) ON UPDATE CASCADE,
  CONSTRAINT `fk_item_shelf_life_outlet` FOREIGN KEY (`outlet_id`) REFERENCES `outlets` (`outlet_id`) ON UPDATE CASCADE ON DELETE SET NULL,
  CONSTRAINT `fk_item_shelf_life_created_by` FOREIGN KEY (`created_by`) REFERENCES `new_employee` (`employee_id`) ON DELETE SET NULL,
  CONSTRAINT `fk_item_shelf_life_updated_by` FOREIGN KEY (`updated_by`) REFERENCES `new_employee` (`employee_id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
