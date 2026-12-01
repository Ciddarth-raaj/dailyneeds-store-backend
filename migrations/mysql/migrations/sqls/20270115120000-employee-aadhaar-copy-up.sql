-- THE AADHAAR COPY: a scan or photo of the employee's Aadhaar card, which HR
-- must have on file for every employee.
--
-- INSERT ONLY. A re-upload adds a row; the newest row is the copy on file and
-- earlier ones stay as history. The file itself is a PRIVATE object in S3 -
-- `s3_key` is its key, never a public URL - and is opened only through a
-- short-lived signed link issued to a caller holding view_employee_sensitive.
CREATE TABLE IF NOT EXISTS `employee_aadhaar_copy` (
  `employee_aadhaar_copy_id` BIGINT       NOT NULL AUTO_INCREMENT,
  `employee_id`              INT          NOT NULL,
  `s3_key`                   VARCHAR(512) NOT NULL,
  `content_type`             VARCHAR(100) NOT NULL,
  `file_size`                INT          NULL,
  `uploaded_by`              INT          NULL,
  `uploaded_at`              TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`employee_aadhaar_copy_id`),
  KEY `idx_employee_aadhaar_copy_employee` (`employee_id`, `employee_aadhaar_copy_id`)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;
