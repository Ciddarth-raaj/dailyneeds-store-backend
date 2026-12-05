-- Drops the column. The Contract Employees sheet shows no bus fare, as before
-- this feature; any recorded rates are lost.
ALTER TABLE `new_employee`
  DROP COLUMN `bus_fare_per_day`;
