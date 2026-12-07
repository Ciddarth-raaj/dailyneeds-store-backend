-- Supplier Payment Advice on WhatsApp.
--
-- Two new tables and three permission keys, nothing else.
--
--   payment_advice           one row per supplier line of a reconciled Tally
--                            payment voucher, pushed by the Tally sync agent
--                            (scripts/payment_advice/tally_sync.py). The row
--                            is the outbox: the worker in
--                            usecase/payment_advice.js sends PENDING rows and
--                            records what happened.
--   payment_advice_contact   a WhatsApp number set by the accounts team for a
--                            Tally ledger. Wins over the ledger's own mobile.
--                            whatsapp NULL with skip = 1 means "never send".
--
-- `source_key` is the Tally voucher GUID plus the payee ledger, so a voucher
-- pushed twice (every sync re-reads the last N days) is one row.

CREATE TABLE IF NOT EXISTS payment_advice (
  payment_advice_id   INT UNSIGNED NOT NULL AUTO_INCREMENT,
  source_key          VARCHAR(255) NOT NULL,
  voucher_no          VARCHAR(64) NULL,
  voucher_type        VARCHAR(64) NULL,
  voucher_date        DATE NULL,
  bank_date           DATE NULL,
  ledger_name         VARCHAR(255) NOT NULL,
  amount              DECIMAL(14,2) NOT NULL,
  bank_ledger         VARCHAR(255) NULL,
  payment_mode        VARCHAR(64) NULL,
  reference_no        VARCHAR(128) NULL,
  narration           VARCHAR(1000) NULL,
  bills_json          JSON NULL,
  party_json          JSON NULL,
  tally_mobile        VARCHAR(32) NULL,
  status              ENUM('PENDING','NO_NUMBER','SENDING','SENT','DELIVERED','READ','FAILED','SKIPPED')
                      NOT NULL DEFAULT 'PENDING',
  skip_reason         VARCHAR(64) NULL,
  sent_to             VARCHAR(20) NULL,
  number_source       VARCHAR(16) NULL,
  wa_message_id       VARCHAR(128) NULL,
  claim_token         CHAR(32) NULL,
  claimed_at          DATETIME NULL,
  attempts            INT UNSIGNED NOT NULL DEFAULT 0,
  failure_code        VARCHAR(64) NULL,
  failure_reason      VARCHAR(500) NULL,
  sent_at             DATETIME NULL,
  delivered_at        DATETIME NULL,
  read_at             DATETIME NULL,
  last_seen_at        DATETIME NULL,
  created_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (payment_advice_id),
  UNIQUE KEY uq_payment_advice_source (source_key),
  KEY idx_payment_advice_status (status),
  KEY idx_payment_advice_bank_date (bank_date),
  KEY idx_payment_advice_ledger (ledger_name),
  KEY idx_payment_advice_wa_message (wa_message_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS payment_advice_contact (
  ledger_name   VARCHAR(255) NOT NULL,
  whatsapp      VARCHAR(20) NULL,
  skip          TINYINT(1) NOT NULL DEFAULT 0,
  updated_by    INT NULL,
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (ledger_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- `all_permissions` has no unique key on permission_key, so each insert
-- guards itself. Administrators (user_type 2) hold every key.
INSERT INTO `all_permissions` (`permission_key`)
  SELECT 'view_payment_advice' FROM DUAL
   WHERE NOT EXISTS (SELECT 1 FROM `all_permissions` WHERE `permission_key` = 'view_payment_advice');
INSERT INTO `all_permissions` (`permission_key`)
  SELECT 'manage_payment_advice' FROM DUAL
   WHERE NOT EXISTS (SELECT 1 FROM `all_permissions` WHERE `permission_key` = 'manage_payment_advice');
-- For the Tally sync service account only: it may push vouchers, nothing else.
INSERT INTO `all_permissions` (`permission_key`)
  SELECT 'ingest_payment_advice' FROM DUAL
   WHERE NOT EXISTS (SELECT 1 FROM `all_permissions` WHERE `permission_key` = 'ingest_payment_advice');
