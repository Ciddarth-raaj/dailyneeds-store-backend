-- BUS FARE PER PRESENT DAY ON THE EMPLOYEE MASTER.
--
-- For Contract employees only: the rupees paid TO THEIR CONTRACTOR for each
-- Present Day, alongside the contractor commission. It is not salary - it
-- never enters gross, net pay, PF or ESI, and no payslip shows it. The Cash
-- Payment Excel's Contract Employees sheet reads it:
--
--     Bus Fare = bus_fare_per_day x Present Days
--
-- ADDITIVE AND BACKWARD-COMPATIBLE. NULLable with no default and no backfill:
-- NULL and 0 both mean "no bus fare", which is every employee today.
ALTER TABLE `new_employee`
  ADD COLUMN `bus_fare_per_day` DECIMAL(8,2) NULL DEFAULT NULL
    COMMENT 'Contract employees: rupees paid to the contractor per Present Day as bus fare; not salary';
