-- =====================================================================
-- Account Sheet: Tender Mix.
--
-- The till slip splits the non-cash tenders into Card, EDC and UPI.
-- card_sales stays and keeps holding their sum, so the Total Difference,
-- the Tally export and the reports read it as before.
--
-- Existing sheets have only the total: it is copied into card_amount so
-- Card + EDC + UPI = card_sales holds for every row.
-- =====================================================================

ALTER TABLE accounts
    ADD COLUMN card_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00 COMMENT 'Tender: Card' AFTER card_sales,
    ADD COLUMN edc_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00 COMMENT 'Tender: EDC' AFTER card_amount,
    ADD COLUMN upi_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00 COMMENT 'Tender: UPI' AFTER edc_amount;

UPDATE accounts SET card_amount = IFNULL(card_sales, 0);
