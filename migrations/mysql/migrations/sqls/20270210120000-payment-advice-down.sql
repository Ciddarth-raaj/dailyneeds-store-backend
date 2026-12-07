-- Reverses 20270210120000-payment-advice-up.sql.
--
-- DESTROYS THE PAYMENT ADVICE HISTORY and the numbers the accounts team set.
-- Only for rolling back a deploy before the module is in use.
DROP TABLE IF EXISTS payment_advice;
DROP TABLE IF EXISTS payment_advice_contact;

DELETE FROM `permissions` WHERE `permission_key` IN (
  'view_payment_advice', 'manage_payment_advice', 'ingest_payment_advice'
);
DELETE FROM `all_permissions` WHERE `permission_key` IN (
  'view_payment_advice', 'manage_payment_advice', 'ingest_payment_advice'
);
