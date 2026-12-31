-- Google Reviews: every Google review of the outlets, with replies a person
-- approves before they are posted (docs/google-reviews.md).
--
--   google_review_connection  one row: the Google login, its refresh token
--                             (AES-256-GCM) and the pending sign-in state
--   google_review_location    one row per outlet listing on Google
--   google_review             CACHE of review content. Google allows 30 days at
--                             most, so rows not re-read for 25 days are deleted
--   google_review_reply       Daily Needs' own record of replies. KEPT. Holds
--                             no review text and no customer name column, and
--                             has no foreign key to google_review on purpose
--
-- Google's review ids are case sensitive, hence ascii_bin.

CREATE TABLE IF NOT EXISTS google_review_connection (
  connection_id        TINYINT UNSIGNED NOT NULL,
  account_name         VARCHAR(191) NULL COMMENT 'accounts/123',
  account_title        VARCHAR(255) NULL,
  refresh_token_enc    VARBINARY(4096) NULL,
  refresh_token_iv     VARBINARY(12) NULL,
  refresh_token_tag    VARBINARY(16) NULL,
  status               ENUM('CONNECTED','BROKEN') NULL,
  last_error           VARCHAR(500) NULL,
  connected_by         INT NULL COMMENT 'user.user_id',
  connected_at         DATETIME NULL,
  first_connected_at   DATETIME NULL COMMENT 'automatic drafts are for reviews after this; a reconnect keeps it',
  oauth_state_hash     CHAR(64) NULL,
  oauth_state_user_id  INT NULL,
  oauth_state_expires  DATETIME NULL,
  updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (connection_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO google_review_connection (connection_id) VALUES (1);

CREATE TABLE IF NOT EXISTS google_review_location (
  location_id          INT UNSIGNED NOT NULL AUTO_INCREMENT,
  location_name        VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'locations/123',
  title                VARCHAR(255) NULL,
  store_code           VARCHAR(64) NULL,
  outlet_id            INT NULL,
  outlet_set_by        INT NULL COMMENT 'user.user_id when chosen by hand; never auto-matched again',
  place_id             VARCHAR(255) NULL,
  average_rating       DECIMAL(3,2) NULL COMMENT 'as Google reports it',
  total_review_count   INT NULL COMMENT 'as Google reports it',
  last_sync_at         DATETIME NULL COMMENT 'last sync that finished without an error',
  last_full_sync_at    DATETIME NULL,
  last_sync_error      VARCHAR(500) NULL,
  is_active            TINYINT(1) NOT NULL DEFAULT 1,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (location_id),
  UNIQUE KEY uq_google_review_location_name (location_name),
  UNIQUE KEY uq_google_review_location_outlet (outlet_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS google_review (
  google_review_id     INT UNSIGNED NOT NULL AUTO_INCREMENT,
  review_id            VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  location_id          INT UNSIGNED NOT NULL,
  reviewer_name        VARCHAR(255) NULL,
  star_rating          TINYINT UNSIGNED NULL,
  comment              TEXT NULL COMMENT 'as Google sent it',
  review_created_at    DATETIME NULL,
  review_updated_at    DATETIME NULL,
  review_update_time   VARCHAR(40) NULL COMMENT 'updateTime exactly as sent, to detect an edit',
  reply_text           TEXT NULL COMMENT 'NULL = no reply on Google',
  reply_updated_at     DATETIME NULL,
  reply_state          VARCHAR(40) NULL,
  policy_violation     VARCHAR(80) NULL,
  fetched_at           DATETIME NOT NULL,
  PRIMARY KEY (google_review_id),
  UNIQUE KEY uq_google_review_review (review_id),
  KEY idx_google_review_location (location_id, review_created_at),
  KEY idx_google_review_fetched (fetched_at),
  CONSTRAINT fk_google_review_location FOREIGN KEY (location_id) REFERENCES google_review_location (location_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS google_review_reply (
  reply_id             INT UNSIGNED NOT NULL AUTO_INCREMENT,
  review_id            VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  location_id          INT UNSIGNED NOT NULL,
  outlet_id            INT NULL,
  action               ENUM('REPLY','EDIT','DELETE') NOT NULL DEFAULT 'REPLY'
                       COMMENT 'EDIT and DELETE record a change to a posted reply',
  status               ENUM('DRAFT','POSTING','POSTED','FAILED','SKIPPED','STALE') NOT NULL DEFAULT 'DRAFT',
  draft_text           TEXT NULL COMMENT 'what the AI wrote',
  final_text           TEXT NULL COMMENT 'what a person wrote or approved',
  language             VARCHAR(16) NULL,
  needs_attention      TINYINT(1) NOT NULL DEFAULT 0,
  ai_call_id           BIGINT NULL,
  is_edited            TINYINT(1) NOT NULL DEFAULT 0,
  review_update_time   VARCHAR(40) NULL,
  skip_reason          VARCHAR(120) NULL,
  created_by           INT NULL COMMENT 'user.user_id; NULL = drafted by the sync',
  approved_by          INT NULL COMMENT 'user.user_id',
  approved_at          DATETIME NULL,
  posted_at            DATETIME NULL,
  failure_code         VARCHAR(64) NULL,
  failure_reason       VARCHAR(500) NULL,
  claim_token          CHAR(32) NULL,
  claimed_at           DATETIME NULL,
  -- One open row per review. A failed EDIT / DELETE changed nothing on Google,
  -- so it is history and does not count as open.
  open_review_id       VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin
                       GENERATED ALWAYS AS (
                         IF(status IN ('DRAFT','POSTING') OR (status = 'FAILED' AND action = 'REPLY'), review_id, NULL)
                       ) STORED,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (reply_id),
  UNIQUE KEY uq_google_review_reply_open (open_review_id),
  KEY idx_google_review_reply_review (review_id),
  KEY idx_google_review_reply_status (status),
  CONSTRAINT fk_google_review_reply_ai FOREIGN KEY (ai_call_id) REFERENCES ai_call_log (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Keys only. Nothing is granted here: rights are given on the rights screen.
INSERT INTO `all_permissions` (`permission_key`)
  SELECT 'view_google_reviews' FROM DUAL
   WHERE NOT EXISTS (SELECT 1 FROM `all_permissions` WHERE `permission_key` = 'view_google_reviews');
INSERT INTO `all_permissions` (`permission_key`)
  SELECT 'reply_google_reviews' FROM DUAL
   WHERE NOT EXISTS (SELECT 1 FROM `all_permissions` WHERE `permission_key` = 'reply_google_reviews');
INSERT INTO `all_permissions` (`permission_key`)
  SELECT 'manage_google_reviews' FROM DUAL
   WHERE NOT EXISTS (SELECT 1 FROM `all_permissions` WHERE `permission_key` = 'manage_google_reviews');
