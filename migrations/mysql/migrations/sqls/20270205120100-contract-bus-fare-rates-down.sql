-- Clears the three rates this migration set (only while still Rs.30).
UPDATE `new_employee`
   SET `bus_fare_per_day` = NULL
 WHERE `employee_id` IN (1981, 2105, 2116)
   AND `bus_fare_per_day` = 30;
