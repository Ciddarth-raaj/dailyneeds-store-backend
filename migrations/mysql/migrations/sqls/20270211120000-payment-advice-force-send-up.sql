-- Supplier Payment Advice: a person's "Send" goes out whatever the date.
--
-- Automatic sending only takes rows with a bank date on or after
-- PAYMENT_ADVICE_START_DATE. `force_send` = 1 marks a row someone queued by
-- hand from the page (Send / Resend / bulk Send); the worker sends it even
-- when its bank date is older, and the Tally sync does not re-skip it.

ALTER TABLE payment_advice
  ADD COLUMN force_send TINYINT(1) NOT NULL DEFAULT 0 AFTER skip_reason;

-- A row can only be PENDING before the start date through a manual Send
-- (the sync files those as SKIPPED), so every PENDING row today was queued
-- by a person. Rows after the start date are sent anyway; marking them
-- changes nothing for them.
UPDATE payment_advice SET force_send = 1 WHERE status = 'PENDING';
