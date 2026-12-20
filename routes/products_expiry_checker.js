const router = require("express").Router();
const Joi = require("@hapi/joi");
const respondError = require("../utils/http");
const { EXPIRY_SCAN_MAX_PHOTOS } = require("../constants/expiry_photo_scan");

// Photos must be ones the app uploaded (asset upload, folder "expiry-checker"):
// the URL is handed to the model, so arbitrary URLs are not accepted.
const isScanPhotoUrl = (value) => {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.pathname.includes("/expiry-checker/");
  } catch (e) {
    return false;
  }
};

const todayInIndia = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

class ProductsExpiryCheckerRoutes {
  constructor(productsExpiryCheckerUsecase, permissions) {
    this.productsExpiryCheckerUsecase = productsExpiryCheckerUsecase;
    this.permissions = permissions;
    this.init();
  }

  init() {
    const canAdd = this.permissions
      ? this.permissions.require("add_expiry_checker")
      : (req, res, next) => next();

    // --- Expiry log from photos (before /:id routes) ---

    const scanSchema = Joi.object({
      photos: Joi.array()
        .items(Joi.object({ url: Joi.string().uri().required() }))
        .min(1)
        .max(EXPIRY_SCAN_MAX_PHOTOS)
        .required()
    });

    router.post("/scan", canAdd, async (req, res) => {
      try {
        const isValid = Joi.validate(req.body, scanSchema);
        if (isValid.error) {
          res.status(400).json({ code: 400, msg: isValid.error.message });
          return;
        }
        if (!req.body.photos.every((p) => isScanPhotoUrl(p.url))) {
          res.status(400).json({ code: 400, msg: "Upload the photos through the app first" });
          return;
        }
        const data = await this.productsExpiryCheckerUsecase.scanPhotos({
          photos: req.body.photos,
          today: todayInIndia()
        });
        res.json({ code: 200, data });
      } catch (err) {
        if (err && (err.code === 503 || err.code === 422)) {
          res.status(err.code).json({ code: err.code, msg: err.message });
          return;
        }
        respondError(res, err);
      }
    });

    const scanSaveSchema = Joi.object({
      branch_id: Joi.number().integer().required(),
      ref_file: Joi.string().uri().optional().allow("", null),
      ref_file_2: Joi.string().uri().optional().allow("", null),
      rows: Joi.array()
        .items(
          Joi.object({
            product_id: Joi.number().integer().positive().required(),
            expiry_date: Joi.string()
              .regex(/^\d{4}-\d{2}-\d{2}$/)
              .required(),
            qty: Joi.number().integer().min(0).required()
          })
        )
        .min(1)
        .max(50)
        .required()
    });

    router.post("/scan/save", canAdd, async (req, res) => {
      try {
        const isValid = Joi.validate(req.body, scanSaveSchema);
        if (isValid.error) {
          res.status(400).json({ code: 400, msg: isValid.error.message });
          return;
        }
        const created_by =
          req.decoded && req.decoded.employee_id ? req.decoded.employee_id : null;
        const result = await this.productsExpiryCheckerUsecase.saveScan({
          ...req.body,
          created_by
        });
        res.json(result);
      } catch (err) {
        respondError(res, err);
      }
    });

    router.get("/", async (req, res) => {
      try {
        const list = await this.productsExpiryCheckerUsecase.getAll();
        res.json({ code: 200, data: list });
      } catch (err) {
        respondError(res, err);
      }
      res.end();
    });

    router.get("/:products_expiry_checker_id", async (req, res) => {
      try {
        const id = parseInt(req.params.products_expiry_checker_id, 10);
        if (isNaN(id)) {
          res.status(400).json({ code: 400, msg: "Invalid products_expiry_checker_id" });
          res.end();
          return;
        }
        const row = await this.productsExpiryCheckerUsecase.getById(id);
        if (!row) {
          res.status(404).json({ code: 404, msg: "Products expiry checker not found" });
          res.end();
          return;
        }
        res.json({ code: 200, data: row });
      } catch (err) {
        respondError(res, err);
      }
      res.end();
    });

    // Items upsert (and insert separately) - must be before /:id to avoid "items" as id
    const itemUpsertSchema = Joi.object({
      products_expiry_checker_id: Joi.number().integer().required(),
      branch_id: Joi.number().integer().required(),
      qty: Joi.number().required(),
      is_verified: Joi.boolean().optional().default(false)
    });

    router.post("/items", async (req, res) => {
      try {
        const isValid = Joi.validate(req.body, itemUpsertSchema);
        if (isValid.error) {
          res.status(400).json({ code: 400, msg: isValid.error.message });
          res.end();
          return;
        }
        const created_by =
          req.decoded && req.decoded.employee_id ? req.decoded.employee_id : null;
        const result = await this.productsExpiryCheckerUsecase.upsertItem({
          ...req.body,
          created_by
        });
        res.json(result);
      } catch (err) {
        respondError(res, err);
      }
      res.end();
    });

    const createSchema = Joi.object({
      product_id: Joi.number().integer().required(),
      expiry_date: Joi.date().required(),
      ref_file: Joi.string().optional().allow("", null),
      items: Joi.array()
        .items(
          Joi.object({
            branch_id: Joi.number().integer().required(),
            qty: Joi.number().required(),
            is_verified: Joi.boolean().optional().default(false)
          })
        )
        .optional()
    });

    router.post("/", async (req, res) => {
      try {
        const isValid = Joi.validate(req.body, createSchema);
        if (isValid.error) {
          res.status(400).json({ code: 400, msg: isValid.error.message });
          res.end();
          return;
        }
        const result = await this.productsExpiryCheckerUsecase.create(req.body);
        res.json(result);
      } catch (err) {
        respondError(res, err);
      }
      res.end();
    });

    const updateSchema = Joi.object({
      product_id: Joi.number().integer().optional(),
      expiry_date: Joi.date().optional(),
      ref_file: Joi.string().optional().allow("", null)
    });

    router.put("/:products_expiry_checker_id", async (req, res) => {
      try {
        const isValid = Joi.validate(req.body, updateSchema);
        if (isValid.error) {
          res.status(400).json({ code: 400, msg: isValid.error.message });
          res.end();
          return;
        }
        const id = parseInt(req.params.products_expiry_checker_id, 10);
        if (isNaN(id)) {
          res.status(400).json({ code: 400, msg: "Invalid products_expiry_checker_id" });
          res.end();
          return;
        }
        const result = await this.productsExpiryCheckerUsecase.update(id, req.body);
        res.json(result);
      } catch (err) {
        respondError(res, err);
      }
      res.end();
    });

    router.delete("/:products_expiry_checker_id", async (req, res) => {
      try {
        const id = parseInt(req.params.products_expiry_checker_id, 10);
        if (isNaN(id)) {
          res.status(400).json({ code: 400, msg: "Invalid products_expiry_checker_id" });
          res.end();
          return;
        }
        const result = await this.productsExpiryCheckerUsecase.delete(id);
        res.json(result);
      } catch (err) {
        respondError(res, err);
      }
      res.end();
    });

    router.delete("/:products_expiry_checker_id/items/:branch_id", async (req, res) => {
      try {
        const products_expiry_checker_id = parseInt(
          req.params.products_expiry_checker_id,
          10
        );
        const branch_id = parseInt(req.params.branch_id, 10);
        if (isNaN(products_expiry_checker_id) || isNaN(branch_id)) {
          res.status(400).json({
            code: 400,
            msg: "Invalid products_expiry_checker_id or branch_id"
          });
          res.end();
          return;
        }
        const result = await this.productsExpiryCheckerUsecase.deleteItem(
          products_expiry_checker_id,
          branch_id
        );
        res.json(result);
      } catch (err) {
        respondError(res, err);
      }
      res.end();
    });
  }

  getRouter() {
    return router;
  }
}

module.exports = (productsExpiryCheckerUsecase, permissions) => {
  return new ProductsExpiryCheckerRoutes(productsExpiryCheckerUsecase, permissions);
};
