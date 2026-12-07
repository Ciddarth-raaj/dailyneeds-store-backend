/**
 * Supplier Payment Advice on WhatsApp - shared constants.
 *
 * Configuration comes from the environment (see docs/payment-advice.md):
 *
 *   PAYMENT_ADVICE_SEND_ENABLED   "true" to let the worker send. Anything else:
 *                                 vouchers are still received and listed, but
 *                                 nothing goes to WhatsApp. DEFAULT OFF.
 *   PAYMENT_ADVICE_START_DATE     YYYY-MM-DD. Payments whose bank (BRS) date is
 *                                 before this are recorded as SKIPPED, never sent.
 *   WA_PHONE_NUMBER_ID            Cloud API phone number id that sends.
 *   WA_ACCESS_TOKEN               System user token (whatsapp_business_messaging).
 *   WA_GRAPH_VERSION              default v21.0
 *   PAYMENT_ADVICE_TEMPLATE       approved template name, default payment_advice
 *   PAYMENT_ADVICE_TEMPLATE_LANG  default en
 *   META_APP_SECRET               verifies the delivery-status webhook signature
 *   META_WEBHOOK_VERIFY_TOKEN     answers Meta's webhook verification
 */

const STATUS = Object.freeze({
  PENDING: "PENDING",
  NO_NUMBER: "NO_NUMBER",
  SENDING: "SENDING",
  SENT: "SENT",
  DELIVERED: "DELIVERED",
  READ: "READ",
  FAILED: "FAILED",
  SKIPPED: "SKIPPED",
});

/** Statuses a row can only move forward from: a webhook never moves one back. */
const DELIVERY_RANK = Object.freeze({ SENT: 1, DELIVERED: 2, READ: 3 });

/** Rows that already went out (or are going): ingest never rewrites them. */
const LOCKED_STATUSES = Object.freeze(["SENDING", "SENT", "DELIVERED", "READ"]);

const SKIP_REASON = Object.freeze({
  BEFORE_START_DATE: "BEFORE_START_DATE",
  NOT_RECONCILED: "NOT_RECONCILED",
  CONTACT_SKIP: "CONTACT_SKIP",
  MANUAL: "MANUAL",
});

const PERMISSION = Object.freeze({
  VIEW: "view_payment_advice",
  MANAGE: "manage_payment_advice",
  INGEST: "ingest_payment_advice",
});

/** Worker tuning. */
const WORKER = Object.freeze({
  INTERVAL_MS: 60 * 1000,
  BATCH: 10,
  // A SENDING row older than this belongs to a pass that died mid-send. It is
  // closed FAILED/INTERRUPTED, never re-sent on its own (it may have gone).
  STALE_SENDING_MS: 15 * 60 * 1000,
  SEND_TIMEOUT_MS: 60 * 1000,
});

/** The company block printed on every advice. Env can override each line. */
function company(env = process.env) {
  return {
    name: env.PAYMENT_ADVICE_COMPANY_NAME || "DailyNeeds Department Store",
    address: env.PAYMENT_ADVICE_COMPANY_ADDRESS || "25 & 26A, 45ft Road, Vallalar Salai, Pondicherry-605011",
    gstin: env.PAYMENT_ADVICE_COMPANY_GSTIN || "34AAJFD4987C1ZD",
    email: env.PAYMENT_ADVICE_COMPANY_EMAIL || "info@dailyneeds.co.in",
    accountsPhone: env.PAYMENT_ADVICE_ACCOUNTS_PHONE || "9788599044",
  };
}

function config(env = process.env) {
  const start = String(env.PAYMENT_ADVICE_START_DATE || "").trim();
  return {
    sendEnabled: String(env.PAYMENT_ADVICE_SEND_ENABLED || "").trim().toLowerCase() === "true",
    startDate: /^\d{4}-\d{2}-\d{2}$/.test(start) ? start : null,
    phoneNumberId: String(env.WA_PHONE_NUMBER_ID || "").trim(),
    accessToken: String(env.WA_ACCESS_TOKEN || "").trim(),
    graphVersion: String(env.WA_GRAPH_VERSION || "v21.0").trim(),
    template: String(env.PAYMENT_ADVICE_TEMPLATE || "payment_advice").trim(),
    templateLang: String(env.PAYMENT_ADVICE_TEMPLATE_LANG || "en").trim(),
    appSecret: String(env.META_APP_SECRET || "").trim(),
    webhookVerifyToken: String(env.META_WEBHOOK_VERIFY_TOKEN || "").trim(),
  };
}

module.exports = {
  STATUS,
  DELIVERY_RANK,
  LOCKED_STATUSES,
  SKIP_REASON,
  PERMISSION,
  WORKER,
  company,
  config,
};
