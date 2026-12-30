-- RetailPilot's values for each purchase bill and debit note as the last sync
-- read them, and when. The screens compare them with the bill as it stands
-- when it is opened, to say "Matches RetailPilot, last checked ...".
-- A table of its own: writing to `purchase` would move its updated_at.
CREATE TABLE IF NOT EXISTS `retailpilot_check` (
  `kind` VARCHAR(12) NOT NULL COMMENT 'purchase or debit_note',
  `record_id` BIGINT NOT NULL COMMENT 'purchase_id or debit_note_id',
  `rp_values` TEXT NOT NULL,
  `checked_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`kind`, `record_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
