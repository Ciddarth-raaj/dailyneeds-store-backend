const express = require("express");
const Joi = require("@hapi/joi");
const respondError = require("../utils/http");
const E = require("../utils/expiry_log");

/**
 * /expiry-log — the expiry log (replaces the WhatsApp expiry group).
 *
 * Permission keys:
 *   view_expiry_log    see the log (own outlet)
 *   add_expiry_log     scan / search / save entries, change qty and status
 *                      of entries at their own outlet
 *   manage_expiry_log  change any outlet's entries; run the barcode sync
 *   all_stores         see and act for every outlet (choose the outlet)
 *
 * The outlet is taken from the login (store_id in the token), never from
 * the request, unless the caller holds all_stores. Staff identity is
 * employee_id only.
 */
const ALL_STORES = "all_stores";

const saveSchema = Joi.object({
  outlet_id: Joi.number().integer().allow(null),
  item_code: Joi.number().integer().allow(null),
  item_name: Joi.string().trim().max(200).allow("", null),
  capture_mode: Joi.string().valid(E.CAPTURE_MODES).required(),
  scanned_barcode: Joi.string().trim().max(40).allow("", null),
  mrp: Joi.number().min(0).max(99999999).allow(null, ""),
  precision: Joi.string().valid(E.PRECISIONS).required(),
  expiry: Joi.string().trim().max(10).allow("", null),
  mfg: Joi.string().trim().max(10).allow("", null),
  batch_no: Joi.string().trim().max(40).allow("", null),
  qty: Joi.number().integer().min(1).max(1000000).required(),
  photo_front_url: Joi.string().uri().max(1024).allow("", null),
  photo_label_url: Joi.string().uri().max(1024).allow("", null),
  on_duplicate: Joi.string().valid("add", "replace").allow(null),
  duplicate_id: Joi.number().integer().allow(null),
});

const patchSchema = Joi.object({
  qty: Joi.number().integer().min(0).max(1000000),
  status: Joi.string().valid(E.STATUSES),
}).or("qty", "status");

const listSchema = Joi.object({
  outlet_id: Joi.number().integer().allow(""),
  status: Joi.string().valid(E.STATUSES).allow(""),
  days: Joi.number().integer().min(-3650).max(3650).allow(""),
  precision: Joi.string().valid(E.PRECISIONS).allow(""),
  supplier: Joi.string().trim().max(40).allow(""),
  not_in_master: Joi.string().valid("1", "true", "0", "false", "").allow(""),
  return_flag: Joi.string().valid("yes", "no", "").allow(""),
  q: Joi.string().trim().max(100).allow(""),
});

class ExpiryLogRoutes {
  /** deps: { usecase, permissions, barcodeSync, nearExpiryDays } */
  constructor(deps) {
    this.deps = deps;
    this.router = express.Router();
    this.init();
  }

  init() {
    const { usecase: U, permissions, barcodeSync } = this.deps;
    const router = this.router;
    const need = (...keys) => permissions.require(...keys);
    const employeeId = (req) =>
      (req.auth && req.auth.employeeId) || (req.decoded && req.decoded.employee_id) || null;
    const ownOutlet = (req) => {
      const s = Number(req.decoded && req.decoded.store_id);
      return Number.isInteger(s) && s > 0 ? s : null;
    };
    const allStores = (req) => permissions.has(req, ALL_STORES);

    const isAdmin = (req) => Number(req.decoded && req.decoded.user_type) === permissions.ADMIN_USER_TYPE;

    /**
     * The outlet this caller logs for. Staff always log for the outlet on
     * their login, even with all_stores (that grant lets them see other
     * outlets' logs, not record stock there); only administrators choose.
     */
    const actingOutlet = async (req, requested) => {
      const want = requested == null || requested === "" ? null : Number(requested);
      if (isAdmin(req)) {
        const o = want || ownOutlet(req);
        if (!o) throw Object.assign(new Error("Choose the outlet"), { status: 400 });
        return o;
      }
      const own = ownOutlet(req);
      if (!own) throw Object.assign(new Error("Your login has no outlet"), { status: 403 });
      if (want && want !== own) throw Object.assign(new Error("You can only log for your own outlet"), { status: 403 });
      return own;
    };

    const handle = (fn) => async (req, res) => {
      try {
        const data = await fn(req, res);
        if (!res.headersSent) res.json({ code: 200, data });
      } catch (err) {
        if (err && Number.isInteger(err.status)) return res.status(err.status).json({ code: err.status, msg: err.message });
        respondError(res, err);
      }
    };
    const validate = (value, schema) => {
      const r = Joi.validate(value, schema, { stripUnknown: true });
      if (r.error) throw Object.assign(new Error(r.error.details.map((d) => d.message).join("; ")), { status: 400 });
      return r.value;
    };

    /** Settings and who the caller is, for the screens. */
    router.get(
      "/config",
      // The capture page needs this too: a capture-only role (add_expiry_log without
      // view_expiry_log) must still load it.
      need("view_expiry_log", "add_expiry_log"),
      handle(async (req) => ({
        near_expiry_days: this.deps.nearExpiryDays,
        outlet_id: ownOutlet(req),
        all_stores: await allStores(req),
        // Capture screen: only administrators pick the outlet.
        choose_outlet: isAdmin(req),
        can_add: await permissions.has(req, "add_expiry_log"),
        can_manage: await permissions.has(req, "manage_expiry_log"),
        statuses: E.STATUSES,
      }))
    );

    router.get(
      "/lookup",
      need("add_expiry_log"),
      handle(async (req) => U.lookup(req.query.barcode, await actingOutlet(req, req.query.outlet_id)))
    );

    router.get(
      "/search",
      need("add_expiry_log"),
      handle(async (req) => U.search(String(req.query.q || ""), req.query.mrp, await actingOutlet(req, req.query.outlet_id)))
    );

    router.get("/suppliers", need("view_expiry_log"), handle(() => U.listSuppliers()));

    router.get(
      "/",
      need("view_expiry_log"),
      handle(async (req) => {
        const f = validate(req.query, listSchema);
        let outletIds;
        if (await allStores(req)) {
          outletIds = f.outlet_id ? [Number(f.outlet_id)] : null;
        } else {
          const own = ownOutlet(req);
          if (!own) throw Object.assign(new Error("Your login has no outlet"), { status: 403 });
          if (f.outlet_id && Number(f.outlet_id) !== own) throw Object.assign(new Error("You can only see your own outlet"), { status: 403 });
          outletIds = [own];
        }
        return U.list({
          outletIds,
          status: f.status || null,
          maxDays: f.days === "" || f.days == null ? null : Number(f.days),
          precision: f.precision || null,
          supplier: f.supplier || null,
          notInMaster: f.not_in_master === "1" || f.not_in_master === "true",
          returnFlag: f.return_flag || null,
          q: f.q || null,
        });
      })
    );

    router.post(
      "/",
      need("add_expiry_log"),
      handle(async (req) => {
        const body = validate(req.body || {}, saveSchema);
        const outlet = await actingOutlet(req, body.outlet_id);
        return U.save(body, outlet, employeeId(req));
      })
    );

    // Manual run of the daily barcode copy. ?dry_run=1 only counts.
    router.post(
      "/barcode-sync",
      need("manage_expiry_log"),
      async (req, res) => {
        try {
          const dryRun = ["1", "true"].includes(String(req.query.dry_run || ""));
          const r = await barcodeSync.run({ dryRun });
          res.status(r.code).json(r);
        } catch (err) {
          respondError(res, err);
        }
      }
    );

    router.get(
      "/:id(\\d+)",
      need("view_expiry_log"),
      handle(async (req) => {
        const row = await U.get(Number(req.params.id));
        if (!row) throw Object.assign(new Error("Entry not found"), { status: 404 });
        if (!(await allStores(req)) && row.outlet_id !== ownOutlet(req)) {
          throw Object.assign(new Error("Entry not found"), { status: 404 });
        }
        return row;
      })
    );

    // Quantity / status. Staff change entries of their own outlet; holders of
    // manage_expiry_log (buyers) or all_stores change any outlet's.
    router.patch(
      "/:id(\\d+)",
      need("add_expiry_log"),
      handle(async (req) => {
        const body = validate(req.body || {}, patchSchema);
        const id = Number(req.params.id);
        const row = await U.get(id);
        if (!row) throw Object.assign(new Error("Entry not found"), { status: 404 });
        const any = (await permissions.has(req, "manage_expiry_log")) || (await allStores(req));
        if (!any && row.outlet_id !== ownOutlet(req)) {
          throw Object.assign(new Error("You can only change entries of your own outlet"), { status: 403 });
        }
        return U.patch(id, body, employeeId(req));
      })
    );
  }

  getRouter() {
    return this.router;
  }
}

module.exports = (deps) => new ExpiryLogRoutes(deps);
