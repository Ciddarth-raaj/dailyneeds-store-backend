-- Only safe while no copy is stored here: those rows have no s3_key.
DELETE FROM `employee_aadhaar_copy` WHERE `s3_key` IS NULL;
ALTER TABLE `employee_aadhaar_copy`
  DROP COLUMN `file_data`,
  MODIFY COLUMN `s3_key` VARCHAR(512) NOT NULL;
