-- Expiry log from photos: the scan keeps both photos as evidence (front of
-- pack in ref_file, date panel in ref_file_2) and marks rows it created.
ALTER TABLE products_expiry_checker
    ADD COLUMN ref_file_2 VARCHAR(2048) NULL COMMENT 'URL to second reference photo' AFTER ref_file,
    ADD COLUMN entry_source VARCHAR(20) NOT NULL DEFAULT 'manual' COMMENT 'manual | photo_scan' AFTER ref_file_2;
