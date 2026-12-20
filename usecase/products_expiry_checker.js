const logger = require("../utils/logger");
const {
  EXPIRY_SCAN_CANDIDATES,
  EXPIRY_SCAN_MATCH_THRESHOLD,
} = require("../constants/expiry_photo_scan");

// Words on packs that say nothing about which product it is.
const STOP_WORDS = new Set([
  "the", "and", "with", "for", "new", "pack", "packet", "pouch", "net", "wt",
  "weight", "qty", "quantity", "mrp", "rs", "inclusive", "all", "taxes",
  "best", "before", "use", "by", "exp", "expiry", "mfg", "pkd", "batch",
  "premium", "special", "original", "classic", "fresh", "pure", "natural",
  "free", "offer", "extra", "value", "combo",
]);

const UNIT_WORDS = new Set(["g", "gm", "gms", "gram", "grams", "kg", "kgs", "ml", "l", "ltr", "litre", "liter", "pc", "pcs", "n"]);

/**
 * Search terms for the item master from what was read off the pack. Brand
 * words first (they narrow most), then name and variant words. Sizes are kept
 * as written in the item master ("500g" and "500"), since names there often
 * end in the pack size.
 */
function buildSearchTerms(item) {
  const words = (text) =>
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(Boolean);
  const out = [];
  const add = (w) => {
    if (!w || out.includes(w)) return;
    out.push(w);
  };
  [...words(item.brand), ...words(item.product_name), ...words(item.variant)]
    .filter((w) => !STOP_WORDS.has(w) && !UNIT_WORDS.has(w))
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w))
    .forEach(add);
  const size = String(item.net_quantity || "")
    .toLowerCase()
    .match(/(\d+(?:\.\d+)?)\s*([a-z]+)?/);
  if (size) {
    if (size[2]) add(`${size[1]}${size[2]}`);
    // A bare "5" matches almost every row; "500" still narrows.
    if (size[1].length >= 3) add(size[1]);
  }
  return out;
}

function daysUntil(dateStr, today) {
  if (!dateStr) return null;
  const a = Date.parse(`${today}T00:00:00Z`);
  const b = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}

class ProductsExpiryCheckerUsecase {
  constructor(productsExpiryCheckerRepo, photoReader) {
    this.productsExpiryCheckerRepo = productsExpiryCheckerRepo;
    this.photoReader = photoReader || require("../services/expiry_photo_reader");
  }

  /**
   * Read the photos, find item-master candidates for every product on them,
   * and let the model pick the match. Writes nothing: staff review the rows
   * and save them with saveScan.
   */
  async scanPhotos({ photos, today }) {
    const read = await this.photoReader.readPhotos({ photos, today });

    const candidatesByIndex = {};
    await Promise.all(
      read.items.map(async (item, index) => {
        const terms = buildSearchTerms(item);
        candidatesByIndex[index] = terms.length
          ? await this.productsExpiryCheckerRepo.searchItemMasterCandidates(
              terms,
              EXPIRY_SCAN_CANDIDATES
            )
          : [];
      })
    );

    let matches = {};
    try {
      matches = await this.photoReader.matchToItemMaster({
        items: read.items,
        candidatesByIndex,
      });
    } catch (err) {
      // The read is still useful: staff pick the product from the candidates.
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.PRODUCTS_EXPIRY_CHECKER",
        code: "USECASE.PRODUCTS_EXPIRY_CHECKER.SCAN_MATCH",
        description: err.toString(),
        category: "",
        ref: {}
      });
    }

    const items = read.items.map((item, index) => {
      const m = matches[index] || null;
      const candidates = (candidatesByIndex[index] || []).map((c) => ({
        product_id: c.product_id,
        name: c.de_name || c.de_display_name || c.gf_item_name || "",
        brand_name: c.brand_name || "",
        size: [c.measure, c.measure_in].filter(Boolean).join(" "),
        image_url: c.image_url || null,
      }));
      return {
        index,
        ...item,
        days_left: daysUntil(item.expiry_date, today),
        match:
          m && m.product_id
            ? {
                product_id: m.product_id,
                confidence: m.confidence,
                reason: m.reason,
                preselect: m.confidence >= EXPIRY_SCAN_MATCH_THRESHOLD,
              }
            : { product_id: null, confidence: 0, reason: (m && m.reason) || "", preselect: false },
        candidates,
      };
    });

    return { model: read.model, photo_issue: read.photo_issue, today, items };
  }

  /**
   * Save the rows staff confirmed. A product + expiry date already in the log
   * gets this branch's qty set on the existing entry; otherwise a new entry is
   * created with both photos as its reference files.
   */
  async saveScan({ branch_id, ref_file, ref_file_2, rows, created_by }) {
    const results = [];
    for (const row of rows) {
      const existing = await this.productsExpiryCheckerRepo.findByProductAndExpiry(
        row.product_id,
        row.expiry_date
      );
      if (existing) {
        await this.productsExpiryCheckerRepo.upsertItem({
          products_expiry_checker_id: existing.products_expiry_checker_id,
          branch_id,
          qty: row.qty,
          is_verified: false,
          created_by,
        });
        if (!existing.ref_file && !existing.ref_file_2 && (ref_file || ref_file_2)) {
          await this.productsExpiryCheckerRepo.update(
            existing.products_expiry_checker_id,
            { ref_file: ref_file || null }
          );
        }
        results.push({
          product_id: row.product_id,
          products_expiry_checker_id: existing.products_expiry_checker_id,
          created: false,
        });
        continue;
      }
      const created = await this.productsExpiryCheckerRepo.create({
        product_id: row.product_id,
        expiry_date: row.expiry_date,
        ref_file,
        ref_file_2,
        source: "photo_scan",
      });
      await this.productsExpiryCheckerRepo.upsertItem({
        products_expiry_checker_id: created.products_expiry_checker_id,
        branch_id,
        qty: row.qty,
        is_verified: false,
        created_by,
      });
      results.push({
        product_id: row.product_id,
        products_expiry_checker_id: created.products_expiry_checker_id,
        created: true,
      });
    }
    return { code: 200, data: results };
  }

  async getAll() {
    try {
      return await this.productsExpiryCheckerRepo.getAll();
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.PRODUCTS_EXPIRY_CHECKER",
        code: "USECASE.PRODUCTS_EXPIRY_CHECKER.GET_ALL",
        description: err.toString(),
        category: "",
        ref: {}
      });
      throw err;
    }
  }

  async getById(products_expiry_checker_id) {
    try {
      return await this.productsExpiryCheckerRepo.getById(products_expiry_checker_id);
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.PRODUCTS_EXPIRY_CHECKER",
        code: "USECASE.PRODUCTS_EXPIRY_CHECKER.GET_BY_ID",
        description: err.toString(),
        category: "",
        ref: {}
      });
      throw err;
    }
  }

  async create(data) {
    try {
      const items = data.items;
      const payload = {
        product_id: data.product_id,
        expiry_date: data.expiry_date,
        ref_file: data.ref_file
      };
      const result = await this.productsExpiryCheckerRepo.create(payload);
      const products_expiry_checker_id = result && result.products_expiry_checker_id;
      if (products_expiry_checker_id && Array.isArray(items) && items.length > 0) {
        const itemsWithId = items.map((it) => ({
          ...it,
          products_expiry_checker_id
        }));
        await this.productsExpiryCheckerRepo.upsertItemsBatch(itemsWithId);
      }
      return result;
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.PRODUCTS_EXPIRY_CHECKER",
        code: "USECASE.PRODUCTS_EXPIRY_CHECKER.CREATE",
        description: err.toString(),
        category: "",
        ref: {}
      });
      throw err;
    }
  }

  async update(products_expiry_checker_id, data) {
    try {
      return await this.productsExpiryCheckerRepo.update(products_expiry_checker_id, data);
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.PRODUCTS_EXPIRY_CHECKER",
        code: "USECASE.PRODUCTS_EXPIRY_CHECKER.UPDATE",
        description: err.toString(),
        category: "",
        ref: {}
      });
      throw err;
    }
  }

  async delete(products_expiry_checker_id) {
    try {
      return await this.productsExpiryCheckerRepo.delete(products_expiry_checker_id);
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.PRODUCTS_EXPIRY_CHECKER",
        code: "USECASE.PRODUCTS_EXPIRY_CHECKER.DELETE",
        description: err.toString(),
        category: "",
        ref: {}
      });
      throw err;
    }
  }

  async getItemsByProductsExpiryCheckerId(products_expiry_checker_id) {
    try {
      return await this.productsExpiryCheckerRepo.getItemsByProductsExpiryCheckerId(
        products_expiry_checker_id
      );
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.PRODUCTS_EXPIRY_CHECKER",
        code: "USECASE.PRODUCTS_EXPIRY_CHECKER.GET_ITEMS",
        description: err.toString(),
        category: "",
        ref: {}
      });
      throw err;
    }
  }

  async upsertItem(data) {
    try {
      return await this.productsExpiryCheckerRepo.upsertItem(data);
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.PRODUCTS_EXPIRY_CHECKER",
        code: "USECASE.PRODUCTS_EXPIRY_CHECKER.UPSERT_ITEM",
        description: err.toString(),
        category: "",
        ref: {}
      });
      throw err;
    }
  }

  async upsertItemsBatch(items) {
    try {
      return await this.productsExpiryCheckerRepo.upsertItemsBatch(items);
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.PRODUCTS_EXPIRY_CHECKER",
        code: "USECASE.PRODUCTS_EXPIRY_CHECKER.UPSERT_ITEMS_BATCH",
        description: err.toString(),
        category: "",
        ref: {}
      });
      throw err;
    }
  }

  async deleteItem(products_expiry_checker_id, branch_id) {
    try {
      return await this.productsExpiryCheckerRepo.deleteItem(
        products_expiry_checker_id,
        branch_id
      );
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.PRODUCTS_EXPIRY_CHECKER",
        code: "USECASE.PRODUCTS_EXPIRY_CHECKER.DELETE_ITEM",
        description: err.toString(),
        category: "",
        ref: {}
      });
      throw err;
    }
  }
}

module.exports = (productsExpiryCheckerRepo, photoReader) => {
  return new ProductsExpiryCheckerUsecase(productsExpiryCheckerRepo, photoReader);
};
module.exports.buildSearchTerms = buildSearchTerms;
module.exports.daysUntil = daysUntil;
