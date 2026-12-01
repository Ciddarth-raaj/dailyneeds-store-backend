-- How each Aadhaar copy was confirmed to BE an Aadhaar before it was
-- accepted ('secure_qr' or 'ocr'), and the last four digits it showed.
ALTER TABLE `employee_aadhaar_copy`
  ADD COLUMN `check_method`  VARCHAR(20) NULL AFTER `uploaded_by`,
  ADD COLUMN `aadhaar_last4` CHAR(4)     NULL AFTER `check_method`;
