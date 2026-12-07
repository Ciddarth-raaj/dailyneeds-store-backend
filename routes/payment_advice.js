const Joi = require("@hapi/joi");
const sendError = require("../utils/route_errors");
const { PERMISSION, config } = require("../constants/payment_advice");
const { verifyWebhookSignature } = require("../services/whatsapp_cloud");

/**
 * Supplier Payment Advice (/payment-advice).
 *
 *   POST /ingest                 Tally sync agent pushes reconciled payments   ingest_payment_advice
 *   GET  /summary                counts and amounts by status                  view_payment_advice
 *   GET  /                       list (date / status / search, paged)          view_payment_advice
 *   GET  /:id                    one advice + the ledger's contact             view_payment_advice
 *   GET  /:id/pdf                the PDF exactly as the supplier gets it       view_payment_advice
 *   POST /:id/resend             FAILED / SKIPPED / NO_NUMBER -> PENDING;       manage_payment_advice
 *                                {force:true} sends a second copy of a sent one
 *   POST /:id/skip               never send this one                           manage_payment_advice
 *   PUT  /contact                set a ledger's WhatsApp number / never send   manage_payment_advice
 *   GET  /webhook                Meta verification handshake                   public (verify token)
 *   POST /webhook                Meta delivery statuses                        public (signed)
 */
class PaymentAdviceRoutes {
  constructor(usecase, permissions) {
    this.usecase = usecase;
    this.permissions = permissions;
    this.router = require("express").Router();
    this.init();
  }

  init() {
    const deny = (req, res) =>
      res.status(403).json({ code: 403, msg: "You do not have permission to perform this action" });
    const need = (...keys) => (this.permissions ? this.permissions.require(...keys) : deny);
    const validate = (value, schema) => {
      const r = Joi.validate(value, schema);
      if (r.error) throw r.error;
      return r.value;
    };
    const idOf = (req) => validate(req.params.id, Joi.number().integer().positive().required());

    // ------------------------------------------------ Meta webhook (public)
    // Declared first so "/webhook" is never taken for an ":id".
    this.router.get("/webhook", (req, res) => {
      const challenge = this.usecase.verifyWebhook(req.query || {});
      if (challenge === null) return res.sendStatus(403);
      res.type("text/plain").send(challenge);
    });

    this.router.post("/webhook", async (req, res) => {
      const { appSecret } = config();
      if (!appSecret) return res.sendStatus(503);
      if (!verifyWebhookSignature(req.rawBody, req.get("x-hub-signature-256"), appSecret)) {
        return res.sendStatus(401);
      }
      // Answer fast: Meta retries slow or failing endpoints.
      res.sendStatus(200);
      try {
        await this.usecase.applyWebhook(req.body);
      } catch (err) {
        console.log("[payment-advice] webhook apply failed", err && err.message);
      }
    });

    // ------------------------------------------------------ Tally sync
    this.router.post("/ingest", need(PERMISSION.INGEST), async (req, res) => {
      try {
        const body = validate(req.body, Joi.object({ records: Joi.array().min(1).max(2000).required() }).unknown(true));
        res.json(await this.usecase.ingest(body.records));
      } catch (err) {
        sendError(res, err);
      }
    });

    // ------------------------------------------------------------ admin
    const listSchema = Joi.object({
      from_date: Joi.string().regex(/^\d{4}-\d{2}-\d{2}$/).allow("", null),
      to_date: Joi.string().regex(/^\d{4}-\d{2}-\d{2}$/).allow("", null),
      status: Joi.string().regex(/^[A-Z_,]+$/).allow("", null),
      search: Joi.string().max(100).allow("", null),
      sort: Joi.string().max(40).allow("", null),
      order: Joi.string().valid("asc", "desc", "ASC", "DESC").allow("", null),
      limit: Joi.number().integer().min(1).max(200),
      offset: Joi.number().integer().min(0),
    });

    this.router.get("/summary", need(PERMISSION.VIEW), async (req, res) => {
      try {
        res.json(await this.usecase.summary(validate(req.query, listSchema)));
      } catch (err) {
        sendError(res, err);
      }
    });

    this.router.get("/", need(PERMISSION.VIEW), async (req, res) => {
      try {
        res.json(await this.usecase.list(validate(req.query, listSchema)));
      } catch (err) {
        sendError(res, err);
      }
    });

    this.router.put("/contact", need(PERMISSION.MANAGE), async (req, res) => {
      try {
        const body = validate(
          req.body,
          Joi.object({
            ledger_name: Joi.string().max(255).required(),
            whatsapp: Joi.string().max(30).allow("", null),
            skip: Joi.boolean().default(false),
          })
        );
        const actor = (req.decoded && (req.decoded.id || req.decoded.user_id)) || null;
        res.json(await this.usecase.setContact(body, actor));
      } catch (err) {
        sendError(res, err);
      }
    });

    this.router.get("/:id", need(PERMISSION.VIEW), async (req, res) => {
      try {
        res.json(await this.usecase.get(idOf(req)));
      } catch (err) {
        sendError(res, err);
      }
    });

    this.router.get("/:id/pdf", need(PERMISSION.VIEW), async (req, res) => {
      try {
        const { buffer, filename } = await this.usecase.pdfOf(idOf(req));
        res.set({
          "Content-Type": "application/pdf",
          "Content-Disposition": `inline; filename="${filename}"`,
          "Cache-Control": "no-store",
        });
        res.end(buffer);
      } catch (err) {
        sendError(res, err);
      }
    });

    this.router.post("/:id/resend", need(PERMISSION.MANAGE), async (req, res) => {
      try {
        const force = Boolean(req.body && req.body.force === true);
        res.json(await this.usecase.resend(idOf(req), { force }));
      } catch (err) {
        sendError(res, err);
      }
    });

    this.router.post("/:id/skip", need(PERMISSION.MANAGE), async (req, res) => {
      try {
        res.json(await this.usecase.skip(idOf(req)));
      } catch (err) {
        sendError(res, err);
      }
    });
  }

  getRouter() {
    return this.router;
  }
}

module.exports = (usecase, permissions) => new PaymentAdviceRoutes(usecase, permissions);
