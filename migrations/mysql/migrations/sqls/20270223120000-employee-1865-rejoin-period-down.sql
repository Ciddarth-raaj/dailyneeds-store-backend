-- Removes the period opened by the up migration, only while it is still open
-- and has no later history. Once the employee has resigned, nothing changes.
START TRANSACTION;

SET @pid = NULL, @old_doj = NULL;

SELECT p.`period_id`, NULLIF(JSON_UNQUOTE(JSON_EXTRACT(e.`detail_json`, '$.previous_date_of_joining')), 'null')
  INTO @pid, @old_doj
  FROM `employee_employment_period` p
  JOIN `employee_lifecycle_event` e ON e.`period_id` = p.`period_id`
 WHERE p.`employee_id` = 1865
   AND p.`period_state` = 'open'
   AND JSON_UNQUOTE(JSON_EXTRACT(e.`detail_json`, '$.source')) = 'migration_20270223120000'
   AND (SELECT COUNT(*) FROM `employee_lifecycle_event` x WHERE x.`period_id` = p.`period_id`) = 1;

UPDATE `new_employee` SET `date_of_joining` = @old_doj
 WHERE `employee_id` = 1865 AND @pid IS NOT NULL;
DELETE FROM `employee_lifecycle_event` WHERE `period_id` = @pid;
DELETE FROM `employee_employment_period` WHERE `period_id` = @pid;

COMMIT;
