-- Shelf Life Capture: dates read from a photo of the date panel (Claude Haiku).
-- ai_call_log now serves more than the expiry log: purpose says which screen,
-- result_json keeps what the model read (the photo itself is never stored).
ALTER TABLE `ai_call_log`
  ADD COLUMN `purpose` VARCHAR(32) NOT NULL DEFAULT 'expiry_log' AFTER `id`,
  ADD COLUMN `employee_id` INT NULL DEFAULT NULL COMMENT 'new_employee.employee_id' AFTER `expiry_log_id`,
  ADD COLUMN `result_json` TEXT NULL AFTER `latency_ms`;

-- How the saved value was entered: typed by hand, the AI reading saved as is,
-- or the AI reading changed by staff before saving.
ALTER TABLE `item_shelf_life`
  ADD COLUMN `date_source` ENUM('typed','ai_accepted','ai_corrected') NOT NULL DEFAULT 'typed' AFTER `expiry_date`,
  ADD COLUMN `ai_call_id` BIGINT NULL DEFAULT NULL AFTER `date_source`,
  ADD CONSTRAINT `fk_item_shelf_life_ai_call` FOREIGN KEY (`ai_call_id`) REFERENCES `ai_call_log` (`id`) ON DELETE SET NULL;
