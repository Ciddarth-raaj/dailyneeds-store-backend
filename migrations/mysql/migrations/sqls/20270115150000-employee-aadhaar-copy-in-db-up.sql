-- THE AADHAAR COPY IS STORED IN THE DATABASE, NOT IN S3.
--
-- The S3 key used for these was published and quarantined, and an identity
-- document should not depend on a bucket in any case. New copies are stored
-- here (`file_data`, a compressed JPEG of a few hundred KB) and are only
-- ever served through the application, to callers holding
-- view_employee_sensitive. `s3_key` stays for the copies uploaded before
-- this change, and is NULL for every copy from now on.
ALTER TABLE `employee_aadhaar_copy`
  MODIFY COLUMN `s3_key` VARCHAR(512) NULL,
  ADD COLUMN `file_data` MEDIUMBLOB NULL AFTER `s3_key`;
