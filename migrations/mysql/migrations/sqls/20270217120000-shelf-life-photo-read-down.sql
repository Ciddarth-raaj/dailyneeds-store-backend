ALTER TABLE `item_shelf_life`
  DROP FOREIGN KEY `fk_item_shelf_life_ai_call`;
ALTER TABLE `item_shelf_life`
  DROP COLUMN `ai_call_id`,
  DROP COLUMN `date_source`;
ALTER TABLE `ai_call_log`
  DROP COLUMN `result_json`,
  DROP COLUMN `employee_id`,
  DROP COLUMN `purpose`;
