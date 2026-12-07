const crypto = require("crypto");
const axios = require("axios");

/**
 * Minimal WhatsApp Cloud API client: upload a PDF, send a template whose
 * header is that document, and verify a webhook signature.
 *
 * The media upload builds its multipart body by hand, so this needs no
 * dependency beyond axios (already in package.json).
 *
 * Errors carry `status`, `metaCode` and a short `message` taken from Meta's
 * error body - never the token.
 */
class WhatsappCloudError extends Error {
  constructor(message, { status = null, metaCode = null } = {}) {
    super(message);
    this.name = "WhatsappCloudError";
    this.status = status;
    this.metaCode = metaCode;
  }
}

function toError(err, step) {
  if (err instanceof WhatsappCloudError) return err;
  const res = err && err.response;
  const e = res && res.data && res.data.error;
  if (res) {
    const msg = (e && (e.error_user_msg || e.message)) || `Meta answered ${res.status}`;
    return new WhatsappCloudError(`${step}: ${String(msg).slice(0, 300)}`, {
      status: res.status,
      metaCode: e && e.code != null ? e.code : null,
    });
  }
  if (err && err.code === "ECONNABORTED") return new WhatsappCloudError(`${step}: timed out`, { status: null });
  return new WhatsappCloudError(`${step}: ${String((err && err.message) || err).slice(0, 300)}`);
}

function createWhatsappCloud({ phoneNumberId, accessToken, graphVersion = "v21.0", http = axios, timeoutMs = 60000 }) {
  const base = `https://graph.facebook.com/${graphVersion}/${phoneNumberId}`;
  const auth = { Authorization: `Bearer ${accessToken}` };

  const assertConfigured = () => {
    if (!phoneNumberId || !accessToken) {
      throw new WhatsappCloudError("WhatsApp is not configured on the server (WA_PHONE_NUMBER_ID / WA_ACCESS_TOKEN)");
    }
  };

  /** Upload a PDF buffer, return Meta's media id. */
  async function uploadPdf(buffer, filename) {
    assertConfigured();
    const boundary = `----dnpa${crypto.randomBytes(12).toString("hex")}`;
    const safeName = String(filename).replace(/["\r\n]/g, "");
    const field = (name, value) =>
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
    const body = Buffer.concat([
      field("messaging_product", "whatsapp"),
      field("type", "application/pdf"),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
          "Content-Type: application/pdf\r\n\r\n"
      ),
      buffer,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    try {
      const res = await http.post(`${base}/media`, body, {
        headers: { ...auth, "Content-Type": `multipart/form-data; boundary=${boundary}` },
        timeout: timeoutMs,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
      });
      if (!res.data || !res.data.id) throw new WhatsappCloudError("upload: Meta returned no media id");
      return res.data.id;
    } catch (err) {
      throw toError(err, "upload");
    }
  }

  /**
   * Send `template` to `to` (91XXXXXXXXXX) with a document header and body
   * parameters. Returns Meta's message id.
   */
  async function sendDocumentTemplate({ to, template, language, mediaId, filename, bodyParams }) {
    assertConfigured();
    const payload = {
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: {
        name: template,
        language: { code: language },
        components: [
          { type: "header", parameters: [{ type: "document", document: { id: mediaId, filename } }] },
          { type: "body", parameters: bodyParams.map((text) => ({ type: "text", text: String(text) })) },
        ],
      },
    };
    try {
      const res = await http.post(`${base}/messages`, payload, {
        headers: { ...auth, "Content-Type": "application/json" },
        timeout: timeoutMs,
      });
      const id = res.data && res.data.messages && res.data.messages[0] && res.data.messages[0].id;
      if (!id) throw new WhatsappCloudError("send: Meta returned no message id");
      return id;
    } catch (err) {
      throw toError(err, "send");
    }
  }

  return { uploadPdf, sendDocumentTemplate };
}

/**
 * True when `signatureHeader` (X-Hub-Signature-256: "sha256=<hex>") matches
 * the raw request body under the app secret. Constant-time compare.
 */
function verifyWebhookSignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret || !rawBody || !signatureHeader) return false;
  const m = /^sha256=([0-9a-f]{64})$/i.exec(String(signatureHeader).trim());
  if (!m) return false;
  const expected = crypto.createHmac("sha256", appSecret).update(rawBody).digest();
  const given = Buffer.from(m[1], "hex");
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

module.exports = { createWhatsappCloud, verifyWebhookSignature, WhatsappCloudError };
