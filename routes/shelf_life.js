const express = require("express");
const Joi = require("@hapi/joi");
const respondError = require("../utils/http");
const { UNITS } = require("../usecase/shelf_life");

/**
 * /shelf-life — shelf life capture (one current value per item).
 *
 *   view_shelf_life  see the list
 *   add_shelf_life   scan / search, save, replace, correct a value
 *
 * Shelf life belongs to the product, not to an outlet, so every holder sees
 * and may correct every entry. The capturing outlet is recorded from the
 * login (store_id) for reference only.
 */
// Either "best before N <unit>" or the MFG and expiry dates printed.
const LIFE = {
  source: Joi.string().valid(["best_before", "dates"]).default("best_before"),
  value: Joi.when("source", { is: "best_before", then: Joi.number().integer().min(1).max(36500).required(), otherwise: Joi.any().strip() }),
  unit: Joi.when("source", { is: "best_before", then: Joi.string().valid(UNITS).required(), otherwise: Joi.any().strip() }),
  precision: Joi.when("source", { is: "dates", then: Joi.string().valid(["day", "month"]).required(), otherwise: Joi.any().strip() }),
  mfg: Joi.when("source", { is: "dates", then: Joi.string().trim().max(10).required(), otherwise: Joi.any().strip() }),
  expiry: Joi.when("source", { is: "dates", then: Joi.string().trim().max(10).required(), otherwise: Joi.any().strip() }),
};

const saveSchema = Joi.object({
  item_code: Joi.number().integer().allow(null),
  item_name: Joi.string().trim().max(200).allow("", null),
  capture_mode: Joi.string().valid(["barcode", "manual"]).required(),
  scanned_barcode: Joi.string().trim().max(40).allow("", null),
  ...LIFE,
  on_existing: Joi.string().valid("replace").allow(null),
  existing_id: Joi.number().integer().allow(null),
});

const patchSchema = Joi.object(LIFE);

const listSchema = Joi.object({
  supplier: Joi.string().trim().max(40).allow(""),
  not_in_master: Joi.string().valid("1", "true", "0", "false", "").allow(""),
  q: Joi.string().trim().max(100).allow(""),
});

class ShelfLifeRoutes {
  /** deps: { usecase, permissions } */
  constructor(deps) {
    this.deps = deps;
    this.router = express.Router();
    this.init();
  }

  init() {
    const { usecase: U, permissions } = this.deps;
    const router = this.router;
    const need = (key) => permissions.require(key);
    const employeeId = (req) =>
      (req.auth && req.auth.employeeId) || (req.decoded && req.decoded.employee_id) || null;
    const ownOutlet = (req) => {
      const s = Number(req.decoded && req.decoded.store_id);
      return Number.isInteger(s) && s > 0 ? s : null;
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

    router.get(
      "/config",
      need("view_shelf_life"),
      handle(async (req) => ({
        outlet_id: ownOutlet(req),
        can_add: await permissions.has(req, "add_shelf_life"),
        units: UNITS,
      }))
    );

    router.get("/lookup", need("add_shelf_life"), handle((req) => U.lookup(req.query.barcode, ownOutlet(req))));
    router.get("/search", need("add_shelf_life"), handle((req) => U.search(String(req.query.q || ""), req.query.mrp, ownOutlet(req))));
    router.get("/suppliers", need("view_shelf_life"), handle(() => U.listSuppliers()));

    router.get(
      "/",
      need("view_shelf_life"),
      handle((req) => {
        const f = validate(req.query, listSchema);
        return U.list({
          supplier: f.supplier || null,
          notInMaster: f.not_in_master === "1" || f.not_in_master === "true",
          q: f.q || null,
        });
      })
    );

    router.post(
      "/",
      need("add_shelf_life"),
      handle((req) => U.save(validate(req.body || {}, saveSchema), ownOutlet(req), employeeId(req)))
    );

    router.patch(
      "/:id(\\d+)",
      need("add_shelf_life"),
      handle((req) => U.patch(Number(req.params.id), validate(req.body || {}, patchSchema), employeeId(req)))
    );
  }

  getRouter() {
    return this.router;
  }
}

module.exports = (deps) => new ShelfLifeRoutes(deps);
