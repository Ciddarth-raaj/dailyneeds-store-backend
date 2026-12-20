-- Expiry log (build spec of 20 Dec 2026, stages 1-2): outlet staff record
-- near-expiry stock here instead of the WhatsApp group. The item master
-- (product_table, synced from RetailPilot) is only read; nothing here
-- writes to it or to the RetailPilot sync tables.

INSERT IGNORE INTO `all_permissions` (`permission_key`) VALUES ('view_expiry_log');
INSERT IGNORE INTO `all_permissions` (`permission_key`) VALUES ('add_expiry_log');
INSERT IGNORE INTO `all_permissions` (`permission_key`) VALUES ('manage_expiry_log');

CREATE TABLE `expiry_log` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  -- The outlet comes from the login (the token's store), never typed.
  -- outlet_code is a snapshot (DN1..DN5, WH) for reports and alerts.
  `outlet_id` INT NOT NULL,
  `outlet_code` VARCHAR(20) NOT NULL,
  -- product_table.product_id (= RetailPilot article id). NULL only when
  -- staff chose "Not in master"; such rows are flagged for the buyer.
  `item_code` INT NULL DEFAULT NULL,
  `item_name` VARCHAR(200) NOT NULL COMMENT 'snapshot at capture',
  `capture_mode` ENUM('barcode', 'photo', 'manual') NOT NULL,
  `match_source` ENUM('barcode', 'ai', 'staff_pick', 'not_in_master') NOT NULL,
  `scanned_barcode` VARCHAR(32) NULL DEFAULT NULL,
  `mrp` DECIMAL(10,2) NULL DEFAULT NULL COMMENT 'MRP on the label; may differ from master',
  `mfg_date` DATE NULL DEFAULT NULL COMMENT 'month-only label: 1st of the month',
  `expiry_date` DATE NULL DEFAULT NULL COMMENT 'month-only label: last day of the month',
  `date_precision` ENUM('day', 'month', 'none') NOT NULL COMMENT 'none = no date printed',
  `shelf_life_days` INT GENERATED ALWAYS AS (DATEDIFF(`expiry_date`, `mfg_date`)) VIRTUAL,
  `batch_no` VARCHAR(40) NULL DEFAULT NULL,
  `qty` INT NOT NULL COMMENT 'pieces',
  `status` ENUM('open', 'markdown', 'transferred', 'returned', 'sold', 'written_off') NOT NULL DEFAULT 'open',
  `photo_front_url` VARCHAR(1024) NULL DEFAULT NULL,
  `photo_label_url` VARCHAR(1024) NULL DEFAULT NULL,
  `ai_result` JSON NULL DEFAULT NULL COMMENT 'raw fields the model returned, for audit (stage 3)',
  `created_by` INT NULL DEFAULT NULL COMMENT 'new_employee.employee_id',
  `updated_by` INT NULL DEFAULT NULL COMMENT 'new_employee.employee_id',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_expiry_log_outlet_expiry` (`outlet_id`, `expiry_date`),
  KEY `idx_expiry_log_item_expiry` (`item_code`, `expiry_date`),
  KEY `idx_expiry_log_status` (`status`),
  CONSTRAINT `fk_expiry_log_outlet` FOREIGN KEY (`outlet_id`) REFERENCES `outlets` (`outlet_id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_expiry_log_item` FOREIGN KEY (`item_code`) REFERENCES `product_table` (`product_id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_expiry_log_created_by` FOREIGN KEY (`created_by`) REFERENCES `new_employee` (`employee_id`) ON DELETE SET NULL,
  CONSTRAINT `fk_expiry_log_updated_by` FOREIGN KEY (`updated_by`) REFERENCES `new_employee` (`employee_id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row per AI call (photo path, stage 3), for the monthly cost report.
CREATE TABLE `ai_call_log` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `expiry_log_id` BIGINT NULL DEFAULT NULL,
  `model` VARCHAR(64) NOT NULL,
  `input_tokens` INT NOT NULL DEFAULT 0,
  `output_tokens` INT NOT NULL DEFAULT 0,
  `cost_usd` DECIMAL(10,6) NOT NULL DEFAULT 0,
  `latency_ms` INT NOT NULL DEFAULT 0,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_ai_call_log_created` (`created_at`),
  CONSTRAINT `fk_ai_call_log_expiry_log` FOREIGN KEY (`expiry_log_id`) REFERENCES `expiry_log` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Read-only local copy of RetailPilot's article barcodes (masterhub), for
-- the scan lookup. Refilled by the barcode sync; never written back. Not
-- FK'd: a barcode can arrive before its article reaches product_table.
CREATE TABLE `expiry_barcode` (
  `barcode` VARCHAR(32) NOT NULL,
  `product_id` INT NOT NULL COMMENT 'RetailPilot article id = product_table.product_id',
  `synced_at` DATETIME NOT NULL,
  PRIMARY KEY (`barcode`, `product_id`),
  KEY `idx_expiry_barcode_product` (`product_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
