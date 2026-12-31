-- A RetailPilot bill corrected in RetailPilot after it was approved or pushed
-- to Tally. Such a bill is frozen in DNDS, so the sync records the difference
-- here for Accounts instead of applying it. One row per purchase:
--   baseline        the values DNDS / Tally hold, compared against
--   current_values  RetailPilot's values when last seen
--   status          open     - shown to Accounts
--                   resolved - Accounts marked it done; baseline is what they
--                              accepted, so only a later change reopens it
-- Who resolved it is in purchase_audit_log. New table: no lock on existing ones.
CREATE TABLE IF NOT EXISTS `purchase_retailpilot_change` (
  `purchase_id` BIGINT NOT NULL,
  `status` VARCHAR(10) NOT NULL DEFAULT 'open',
  `baseline` TEXT NOT NULL,
  `current_values` TEXT NOT NULL,
  `fingerprint` CHAR(40) NOT NULL,
  `detected_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`purchase_id`),
  KEY `idx_purchase_retailpilot_change_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
