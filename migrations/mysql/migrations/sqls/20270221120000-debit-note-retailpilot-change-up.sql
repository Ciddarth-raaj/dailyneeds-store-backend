-- A debit note changed or cancelled in RetailPilot after it was approved,
-- pushed to Tally or saved by Accounts, when the sync no longer writes it.
-- As purchase_retailpilot_change (20270220120000), one row per debit note:
-- baseline is what DNDS / Tally hold, current_values RetailPilot's now;
-- status open is shown to Accounts, resolved was marked done, with who and
-- when. New table: no lock on existing ones.
CREATE TABLE IF NOT EXISTS `debit_note_retailpilot_change` (
  `debit_note_id` BIGINT NOT NULL,
  `status` VARCHAR(10) NOT NULL DEFAULT 'open',
  `baseline` TEXT NOT NULL,
  `current_values` TEXT NOT NULL,
  `fingerprint` CHAR(40) NOT NULL,
  `detected_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `resolved_at` TIMESTAMP NULL DEFAULT NULL,
  `resolved_by_user_id` INT NULL,
  `resolved_by_employee_id` INT NULL,
  PRIMARY KEY (`debit_note_id`),
  KEY `idx_debit_note_retailpilot_change_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
