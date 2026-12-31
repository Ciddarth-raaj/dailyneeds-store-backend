const crypto = require("crypto");
const logger = require("../utils/logger");
const {
  STATUS,
  LOCKED_STATUSES,
  SKIP_REASON,
  WORKER,
  config: readConfig,
} = require("../constants/payment_advice");
const {
  normaliseMobile,
  inr,
  ddmmyyyy,
  paymentReference,
  safeFileName,
} = require("../utils/payment_advice");

/**
 * SUPPLIER PAYMENT ADVICE ON WHATSAPP.
 *
 * ================================================================ FLOW ===
 *
 *   ingest   The Tally sync agent (scripts/payment_advice/tally_sync.py, on
 *            the Tally server) POSTs reconciled supplier payments. Each is
 *            upserted by source_key and given a status:
 *              SKIPPED  bank (BRS) date before PAYMENT_ADVICE_START_DATE, no
 *                       bank date at all, or the ledger is set "never send"
 *              NO_NUMBER  no WhatsApp number from the team or from Tally
 *              PENDING    ready to send
 *            A row that has already gone out is never rewritten.
 *   worker   recover -> claim -> send -> record, the payslip-notification
 *            pattern: SENDING rows a dead pass left are closed FAILED /
 *            INTERRUPTED and NEVER re-sent automatically (the supplier may
 *            already have it); a person decides with Resend.
 *   webhook  Meta's status callbacks move SENT -> DELIVERED -> READ (never
 *            back), or SENT -> FAILED.
 *
 * NOTHING IS SENT unless PAYMENT_ADVICE_SEND_ENABLED=true. With it off the
 * module still receives and lists vouchers, so it can be checked first.
 *
 * Logs carry ids and codes, not amounts or phone numbers.
 */

class BusinessRuleError extends Error {
  constructor(message) {
    super(message);
    this.name = "BusinessRuleError";
  }
}
class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = "NotFoundError";
  }
}

const iso = (v) => {
  if (!v) return null;
  const s = String(v).trim();
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(s.slice(0, 10)) ? s.slice(0, 10) : null;
};

const dateOnly = (v) => {
  if (!v) return null;
  if (v instanceof Date) {
    const p = (n) => String(n).padStart(2, "0");
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  return String(v).slice(0, 10);
};

/** Which number to use: the team's (override / skip), else Tally's mobile. */
function resolveRecipient(contact, tallyMobile) {
  if (contact && Number(contact.skip) === 1) return { skip: true, to: "", source: "contact" };
  const fromContact = contact ? normaliseMobile(contact.whatsapp) : "";
  if (fromContact) return { skip: false, to: fromContact, source: "contact" };
  const fromTally = normaliseMobile(tallyMobile);
  if (fromTally) return { skip: false, to: fromTally, source: "tally" };
  return { skip: false, to: "", source: null };
}

/** Status for a freshly received (or refreshed) advice. */
function initialStatus(record, contact, startDate) {
  if (!record.bank_date) return { status: STATUS.SKIPPED, skip_reason: SKIP_REASON.NOT_RECONCILED };
  if (startDate && record.bank_date < startDate) {
    return { status: STATUS.SKIPPED, skip_reason: SKIP_REASON.BEFORE_START_DATE };
  }
  const r = resolveRecipient(contact, record.tally_mobile);
  if (r.skip) return { status: STATUS.SKIPPED, skip_reason: SKIP_REASON.CONTACT_SKIP };
  if (!r.to) return { status: STATUS.NO_NUMBER, skip_reason: null };
  return { status: STATUS.PENDING, skip_reason: null };
}

/** Validate and shape one record from the sync agent. Throws on bad input. */
function normaliseRecord(raw) {
  const s = (v, max) => (v === null || v === undefined ? null : String(v).trim().slice(0, max) || null);
  const source_key = s(raw.source_key, 255);
  const ledger_name = s(raw.ledger_name, 255);
  const amount = Number(raw.amount);
  if (!source_key || !ledger_name || !Number.isFinite(amount) || amount <= 0) {
    throw new BusinessRuleError("Each record needs source_key, ledger_name and a positive amount");
  }
  const bills = Array.isArray(raw.bills)
    ? raw.bills.slice(0, 200).map((b) => ({
        ref: s(b && b.ref, 120) || "-",
        type: s(b && b.type, 40) || "",
        amount: Math.abs(Number(b && b.amount) || 0),
      }))
    : [];
  const party = raw.party && typeof raw.party === "object" ? raw.party : {};
  return {
    source_key,
    voucher_no: s(raw.voucher_no, 64),
    voucher_type: s(raw.voucher_type, 64),
    voucher_date: iso(raw.voucher_date),
    bank_date: iso(raw.bank_date),
    ledger_name,
    amount: Math.round(amount * 100) / 100,
    bank_ledger: s(raw.bank_ledger, 255),
    payment_mode: s(raw.payment_mode, 64),
    reference_no: s(raw.reference_no, 128),
    narration: s(raw.narration, 1000),
    bills,
    party: {
      address: Array.isArray(party.address) ? party.address.slice(0, 4).map((a) => String(a).slice(0, 200)) : [],
      gstin: s(party.gstin, 20),
      // the supplier's bank account the payment went to (from Tally)
      account_no: s(party.account_no, 34),
      ifsc: (s(party.ifsc, 11) || "").toUpperCase() || null,
      bank_name: s(party.bank_name, 120),
    },
    tally_mobile: s(raw.tally_mobile, 32),
  };
}

function failureOf(err) {
  if (!err) return { code: "UNKNOWN", reason: null };
  if (err.code === "SEND_TIMEOUT") return { code: "TIMEOUT", reason: "No answer from WhatsApp in time" };
  const msg = String(err.message || err);
  if (/not configured/i.test(msg)) return { code: "NOT_CONFIGURED", reason: msg };
  if (err.name === "WhatsappCloudError") {
    const code = err.metaCode != null ? `META_${err.metaCode}` : err.status ? `HTTP_${err.status}` : "META";
    return { code, reason: msg.slice(0, 300) };
  }
  return { code: "PDF_OR_INTERNAL", reason: msg.slice(0, 300) };
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      t = setTimeout(() => {
        const e = new Error("send timed out");
        e.code = "SEND_TIMEOUT";
        reject(e);
      }, ms);
    }),
  ]).finally(() => clearTimeout(t));
}

class PaymentAdviceUsecase {
  /**
   * @param repo         repository/payment_advice
   * @param deps.pdf     services/pdf (withBrowser)
   * @param deps.renderPdf  (pdf, advice) => Buffer   (services/payment_advice_pdf)
   * @param deps.createWhatsapp  (cfg) => { uploadPdf, sendDocumentTemplate }
   * @param deps.env     process.env by default
   */
  constructor(repo, deps = {}) {
    this.repo = repo;
    this.pdf = deps.pdf;
    this.renderPdf = deps.renderPdf;
    this.createWhatsapp = deps.createWhatsapp;
    this.env = deps.env || process.env;
    this.timer = null;
    this.running = false;
    this.again = false;
  }

  cfg() {
    return readConfig(this.env);
  }

  // ------------------------------------------------------------- ingest

  async ingest(records) {
    if (!Array.isArray(records) || records.length === 0) throw new BusinessRuleError("No records");
    if (records.length > 2000) throw new BusinessRuleError("At most 2000 records per request");
    const clean = records.map(normaliseRecord);
    const { startDate } = this.cfg();
    const existing = await this.repo.findBySourceKeys(clean.map((r) => r.source_key));
    const contacts = await this.repo.getContacts([...new Set(clean.map((r) => r.ledger_name))]);
    const result = { received: clean.length, created: 0, updated: 0, unchanged: 0, pending: 0, no_number: 0, skipped: 0 };

    for (const rec of clean) {
      const prev = existing.get(rec.source_key);
      // A row a person chose to send stays wanted, whatever its date.
      const forced = Boolean(prev && Number(prev.force_send) === 1);
      const st = initialStatus(rec, contacts.get(rec.ledger_name), forced ? null : startDate);
      const row = { ...rec, ...st };
      if (!prev) {
        await this.repo.insertAdvice(row);
        result.created += 1;
      } else if (LOCKED_STATUSES.includes(prev.status)) {
        await this.repo.touchSeen(prev.payment_advice_id);
        result.unchanged += 1;
        continue;
      } else if (prev.status === STATUS.FAILED) {
        // A failed send waits for a person; new data does not re-arm it.
        await this.repo.touchSeen(prev.payment_advice_id);
        result.unchanged += 1;
        continue;
      } else if (prev.status === STATUS.SKIPPED && st.status !== STATUS.SKIPPED) {
        // Skipped by hand stays skipped; skipped for "not reconciled" can wake.
        const full = await this.repo.getById(prev.payment_advice_id);
        if (full && full.skip_reason === SKIP_REASON.MANUAL) {
          await this.repo.touchSeen(prev.payment_advice_id);
          result.unchanged += 1;
          continue;
        }
        await this.repo.refreshAdvice(prev.payment_advice_id, row);
        result.updated += 1;
      } else {
        await this.repo.refreshAdvice(prev.payment_advice_id, row);
        result.updated += 1;
      }
      if (st.status === STATUS.PENDING) result.pending += 1;
      else if (st.status === STATUS.NO_NUMBER) result.no_number += 1;
      else result.skipped += 1;
    }
    logger.info(`[payment-advice] ingest ${JSON.stringify(result)}`);
    if (result.pending) this.kick();
    return { code: 200, ...result };
  }

  // ------------------------------------------------------------- worker

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.kick(), WORKER.INTERVAL_MS);
    if (this.timer.unref) this.timer.unref();
    this.kick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Run a pass now, or right after the current one. Never throws. */
  kick() {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.pass()
      .catch((err) => logger.error(`[payment-advice] pass failed: ${err && err.message}`))
      .finally(() => {
        this.running = false;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  async pass() {
    const cfg = this.cfg();
    const closed = await this.repo.closeStaleSending(WORKER.STALE_SENDING_MS);
    if (closed) logger.warn(`[payment-advice] closed ${closed} interrupted send(s)`);
    if (!cfg.sendEnabled) return { sent: 0, disabled: true };

    let sent = 0;
    for (;;) {
      const token = crypto.randomBytes(16).toString("hex");
      const batch = await this.repo.claim(token, WORKER.BATCH, cfg.startDate);
      if (!batch.length) break;
      const wa = this.createWhatsapp(cfg);
      for (const advice of batch) {
        if (await this.sendOne(advice, token, cfg, wa)) sent += 1;
      }
      if (batch.length < WORKER.BATCH) break;
    }
    return { sent };
  }

  async sendOne(advice, token, cfg, wa) {
    const id = advice.payment_advice_id;
    try {
      const contact = await this.repo.getContact(advice.ledger_name);
      const r = resolveRecipient(contact, advice.tally_mobile);
      if (r.skip) {
        await this.repo.markSkippedFromSending(id, token, SKIP_REASON.CONTACT_SKIP);
        return false;
      }
      if (!r.to) {
        await this.repo.markNoNumber(id, token);
        return false;
      }
      const filename = `PaymentAdvice_${safeFileName(advice.ledger_name)}_${safeFileName(advice.voucher_no || id)}.pdf`;
      const messageId = await withTimeout(
        (async () => {
          const pdf = await this.renderPdf(this.pdf, advice, this.env);
          const mediaId = await wa.uploadPdf(pdf, filename);
          return wa.sendDocumentTemplate({
            to: r.to,
            template: cfg.template,
            language: cfg.templateLang,
            mediaId,
            filename,
            bodyParams: [advice.ledger_name, inr(advice.amount), ddmmyyyy(dateOnly(advice.voucher_date)), paymentReference(advice)],
          });
        })(),
        WORKER.SEND_TIMEOUT_MS
      );
      await this.repo.markSent(id, token, { sent_to: r.to, number_source: r.source, wa_message_id: messageId });
      logger.info(`[payment-advice] sent id=${id}`);
      return true;
    } catch (err) {
      const f = failureOf(err);
      await this.repo.markFailed(id, token, { failure_code: f.code, failure_reason: f.reason });
      logger.warn(`[payment-advice] failed id=${id} code=${f.code}`);
      return false;
    }
  }

  // ------------------------------------------------------------ webhook

  /** Meta's GET verification handshake. Returns the challenge or null. */
  verifyWebhook(query) {
    const { webhookVerifyToken } = this.cfg();
    if (!webhookVerifyToken) return null;
    if (query["hub.mode"] === "subscribe" && query["hub.verify_token"] === webhookVerifyToken) {
      return String(query["hub.challenge"] || "");
    }
    return null;
  }

  /** Apply the statuses in one webhook body. Unknown message ids are ignored. */
  async applyWebhook(body) {
    let applied = 0;
    for (const entry of (body && body.entry) || []) {
      for (const change of entry.changes || []) {
        for (const st of (change.value && change.value.statuses) || []) {
          if (!st || !st.id || !["delivered", "read", "failed"].includes(st.status)) continue;
          const at = st.timestamp ? new Date(Number(st.timestamp) * 1000) : new Date();
          const err = (st.errors && st.errors[0]) || {};
          await this.repo.applyDeliveryStatus(st.id, st.status, at, {
            code: err.code != null ? `META_${err.code}` : "META_FAILED",
            reason: err.title || err.message || "WhatsApp could not deliver the message",
          });
          applied += 1;
        }
      }
    }
    return applied;
  }

  // -------------------------------------------------------------- admin

  async list(filters) {
    const limit = Math.min(Math.max(Number(filters.limit) || 50, 1), 200);
    const offset = Math.max(Number(filters.offset) || 0, 0);
    const data = await this.repo.list({ ...filters, limit, offset });
    const { sendEnabled, startDate } = this.cfg();
    return { code: 200, ...data, send_enabled: sendEnabled, start_date: startDate };
  }

  async summary(filters) {
    const { sendEnabled, startDate, phoneNumberId } = this.cfg();
    return {
      code: 200,
      summary: await this.repo.summary(filters),
      send_enabled: sendEnabled,
      start_date: startDate,
      configured: Boolean(phoneNumberId),
    };
  }

  async get(id) {
    const row = await this.repo.getById(id);
    if (!row) throw new NotFoundError("Payment advice not found");
    const contact = await this.repo.getContact(row.ledger_name);
    return { code: 200, advice: row, contact };
  }

  async pdfOf(id) {
    const row = await this.repo.getById(id);
    if (!row) throw new NotFoundError("Payment advice not found");
    const buffer = await this.renderPdf(this.pdf, row, this.env);
    const filename = `PaymentAdvice_${safeFileName(row.ledger_name)}_${safeFileName(row.voucher_no || id)}.pdf`;
    return { buffer, filename };
  }

  /**
   * Resend: FAILED, SKIPPED or NO_NUMBER back to PENDING. A row that went out
   * (SENT/DELIVERED/READ) is resent only with `force`, so a second copy is
   * always a person's explicit choice.
   */
  async resend(id, { force = false } = {}) {
    const row = await this.repo.getById(id);
    if (!row) throw new NotFoundError("Payment advice not found");
    const from = ["FAILED", "SKIPPED", "NO_NUMBER"];
    if (force) from.push("SENT", "DELIVERED", "READ");
    if (!from.includes(row.status)) {
      throw new BusinessRuleError(
        row.status === "SENDING"
          ? "This advice is being sent right now"
          : "This advice was already sent. Use 'send again' to send a second copy."
      );
    }
    const contact = await this.repo.getContact(row.ledger_name);
    const r = resolveRecipient(contact, row.tally_mobile);
    if (r.skip) throw new BusinessRuleError("This supplier is set to 'never send'. Change that first.");
    if (!r.to) throw new BusinessRuleError("No WhatsApp number for this supplier. Add one first.");
    if (!(await this.repo.requeue(id, from))) throw new BusinessRuleError("The advice changed meanwhile; reload");
    this.kick();
    return { code: 200 };
  }

  async skip(id) {
    const ok = await this.repo.skip(id, SKIP_REASON.MANUAL);
    if (!ok) throw new BusinessRuleError("Only a waiting or failed advice can be skipped");
    return { code: 200 };
  }

  /**
   * Set the WhatsApp number for a ledger (or "never send"). Waiting rows of
   * that ledger follow at once: NO_NUMBER -> PENDING, or -> SKIPPED.
   */
  async setContact({ ledger_name, whatsapp, skip }, actorUserId) {
    const name = String(ledger_name || "").trim();
    if (!name) throw new BusinessRuleError("ledger_name is required");
    let number = null;
    if (!skip) {
      number = normaliseMobile(whatsapp);
      if (!number) throw new BusinessRuleError("Enter a valid 10-digit Indian mobile number");
    }
    await this.repo.upsertContact({ ledger_name: name, whatsapp: number, skip: Boolean(skip), updated_by: actorUserId || null });
    let released = 0;
    let skipped = 0;
    if (skip) skipped = await this.repo.skipWaitingForLedger(name, SKIP_REASON.CONTACT_SKIP);
    else released = await this.repo.releaseNoNumber(name);
    if (released) this.kick();
    return { code: 200, whatsapp: number, skip: Boolean(skip), released, skipped };
  }
}

module.exports = (repo, deps) => new PaymentAdviceUsecase(repo, deps);
module.exports._internals = { resolveRecipient, initialStatus, normaliseRecord, failureOf };
