const Joi = require("@hapi/joi");
const sendError = require("../utils/route_errors");
const { PERMISSION } = require("../constants/google_reviews");
const { resolveViewer } = require("../utils/google_reviews");

/**
 * Google Reviews (/google-reviews). docs/google-reviews.md
 *
 *   GET    /status                    what works, what is missing        any of the three keys
 *   GET    /summary                   one card per outlet, scoped        any
 *   GET    /                          list, scoped                       any
 *   POST   /sync                      start a sync                       manage
 *   GET    /oauth/start               { url } of Google's sign-in        manage
 *   GET    /oauth/callback            Google's redirect                  public, one-time state
 *   PUT    /locations/:id             match a listing to an outlet       manage
 *   PUT    /replies/:id               edit a draft                       reply
 *   POST   /replies/:id/approve       POSTS the exact text shown         reply
 *   POST   /replies/:id/skip          close a draft                      reply
 *   POST   /:reviewId/draft           AI draft, or { text } typed        reply
 *   PUT    /:reviewId/posted-reply    change a reply posted here         reply
 *   DELETE /:reviewId/posted-reply    delete a reply posted here         reply
 *
 * A person who may reply or manage may also read: neither needs the view key.
 */
class GoogleReviewsRoutes {
  constructor({ usecase, permissions, branchRepo }) {
    this.usecase = usecase;
    this.permissions = permissions;
    this.branchRepo = branchRepo;
    this.router = require("express").Router();
    this.init();
  }

  init() {
    const { VIEW, REPLY, MANAGE } = PERMISSION;
    const need = (...keys) => this.permissions.require(...keys);
    const validate = (value, schema) => {
      const r = Joi.validate(value, schema);
      if (r.error) throw r.error;
      return r.value;
    };
    const idOf = (req) => validate(req.params.id, Joi.number().integer().positive().required());
    const reviewIdOf = (req) => validate(req.params.reviewId, Joi.string().regex(/^[A-Za-z0-9_\-=.]{1,191}$/).required());
    const text = Joi.string().max(4096).required();
    const confirm = Joi.boolean().valid(true).required();

    /** Handler with the caller's scope, resolved on every request. */
    const on = (fn) => async (req, res) => {
      try {
        const viewer = await resolveViewer(await this.permissions.actorFor(req), this.branchRepo);
        res.json(await fn(viewer, req));
      } catch (err) {
        sendError(res, err);
      }
    };

    this.router.get("/status", need(VIEW, REPLY, MANAGE), on((v) => this.usecase.status(v)));
    this.router.get("/summary", need(VIEW, REPLY, MANAGE), on((v) => this.usecase.summary(v)));

    const date = Joi.string().regex(/^\d{4}-\d{2}-\d{2}$/).allow("");
    const listSchema = Joi.object({
      waiting: Joi.boolean(),
      outlet_id: Joi.number().integer().positive().allow(""),
      location_id: Joi.number().integer().positive().allow(""),
      stars: Joi.number().integer().min(1).max(5).allow(""),
      replied: Joi.string().valid("yes", "no", ""),
      from_date: date,
      to_date: date,
      search: Joi.string().max(100).allow(""),
      limit: Joi.number().integer().min(1).max(100).default(20),
      offset: Joi.number().integer().min(0).default(0),
    });
    this.router.get("/", need(VIEW, REPLY, MANAGE), on((v, req) => this.usecase.list(v, validate(req.query, listSchema))));

    this.router.post("/sync", need(MANAGE), on((v, req) =>
      this.usecase.syncNow(v, validate(req.body || {}, Joi.object({ full: Joi.boolean().default(false) })))
    ));

    // ------------------------------------------------------ Google sign-in
    this.router.get("/oauth/start", need(MANAGE), on((v) => this.usecase.startConnect(v)));

    // Public (middlewares/auth.js): the browser arrives from Google without our
    // token. Its address holds the one-time code and state, so nothing here
    // may log the request, and no page is rendered at that address.
    this.router.get("/oauth/callback", async (req, res) => {
      const one = (v) => (typeof v === "string" && v.length <= 2048 ? v : "");
      const { code, state, error } = req.query || {};
      const url = await this.usecase.finishConnect({ code: one(code), state: one(state), error: Boolean(error) });
      res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      res.redirect(302, url);
    });

    this.router.put("/locations/:id", need(MANAGE), on((v, req) => {
      const body = validate(req.body, Joi.object({ outlet_id: Joi.number().integer().positive().allow(null).required() }));
      return this.usecase.setLocationOutlet(v, idOf(req), body.outlet_id);
    }));

    // ------------------------------------------------------------- replies
    this.router.put("/replies/:id", need(REPLY), on((v, req) =>
      this.usecase.edit(v, idOf(req), validate(req.body, Joi.object({ text })).text)
    ));
    this.router.post("/replies/:id/approve", need(REPLY), on((v, req) =>
      this.usecase.approve(v, idOf(req), validate(req.body, Joi.object({ text })).text)
    ));
    this.router.post("/replies/:id/skip", need(REPLY), on((v, req) => this.usecase.skipReply(v, idOf(req))));

    this.router.post("/:reviewId/draft", need(REPLY), on((v, req) =>
      this.usecase.draft(v, reviewIdOf(req), validate(req.body || {}, Joi.object({ text: text.optional() })))
    ));
    this.router.put("/:reviewId/posted-reply", need(REPLY), on((v, req) =>
      this.usecase.changePosted(v, reviewIdOf(req), validate(req.body, Joi.object({ text, confirm })).text)
    ));
    this.router.delete("/:reviewId/posted-reply", need(REPLY), on((v, req) => {
      validate({ confirm: (req.query || {}).confirm }, Joi.object({ confirm }));
      return this.usecase.changePosted(v, reviewIdOf(req), null);
    }));
  }

  getRouter() {
    return this.router;
  }
}

module.exports = (deps) => new GoogleReviewsRoutes(deps);
