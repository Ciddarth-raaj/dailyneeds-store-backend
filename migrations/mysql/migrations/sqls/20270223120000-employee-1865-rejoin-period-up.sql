-- Employee 1865: record a rejoin that was never recorded.
--
-- Their latest employment period closed on 2026-05-01, but the master was set
-- back to active without the Rejoin action, so no period is open and a
-- resignation cannot be recorded. HR confirmed they left and came back on
-- 2026-09-02. This writes what Rejoin would have written: a new open period,
-- its event, and the master's current joining date. The earlier period is not
-- touched. If the data is not in exactly that state, nothing is changed.
START TRANSACTION;

SET @prev_id = NULL, @prev_no = NULL, @old_doj = NULL, @new_id = NULL;

SELECT p.`period_id`, p.`period_no`, DATE_FORMAT(ne.`date_of_joining`, '%Y-%m-%d')
  INTO @prev_id, @prev_no, @old_doj
  FROM `new_employee` ne
  JOIN `employee_employment_period` p ON p.`employee_id` = ne.`employee_id`
 WHERE ne.`employee_id` = 1865
   AND ne.`status` = 1
   AND p.`period_state` = 'closed'
   AND p.`ended_on` = '2026-05-01'
   AND p.`period_no` = (SELECT MAX(m.`period_no`) FROM `employee_employment_period` m
                         WHERE m.`employee_id` = 1865)
   FOR UPDATE;

INSERT INTO `employee_employment_period`
  (`employee_id`, `period_no`, `period_state`, `joined_on`, `source`, `needs_review`)
SELECT 1865, @prev_no + 1, 'open', '2026-09-02', 'local', 0
  FROM DUAL
 WHERE @prev_id IS NOT NULL;

SET @new_id = IF(@prev_id IS NULL, NULL, LAST_INSERT_ID());

INSERT INTO `employee_lifecycle_event` (`employee_id`, `period_id`, `event_type`, `detail_json`)
SELECT 1865, @new_id, 'period_opened',
       JSON_OBJECT('reason', 'rejoin',
                   'period_no', @prev_no + 1,
                   'previous_period_id', @prev_id,
                   'previous_ended_on', '2026-05-01',
                   'joined_on', '2026-09-02',
                   'previous_date_of_joining', @old_doj,
                   'source', 'migration_20270223120000')
  FROM DUAL
 WHERE @new_id IS NOT NULL;

UPDATE `new_employee`
   SET `date_of_joining` = '2026-09-02', `resignation_date` = NULL
 WHERE `employee_id` = 1865 AND @new_id IS NOT NULL;

COMMIT;
