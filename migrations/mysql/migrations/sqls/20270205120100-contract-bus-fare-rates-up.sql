-- BUS FARE RATES, as requested: Rs.30 per Present Day for three Contract
-- employees - 1981 Bharathi G, 2105 Anjuladevi, 2116 Amudha. Only a row that
-- is still Contract and has no rate yet is set, so re-running changes nothing
-- and a rate HR has already entered is kept.
UPDATE `new_employee`
   SET `bus_fare_per_day` = 30
 WHERE `employee_id` IN (1981, 2105, 2116)
   AND `employment_type` = 'Contract'
   AND `bus_fare_per_day` IS NULL;
