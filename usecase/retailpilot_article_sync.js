const logger = require("../utils/logger");
const A = require("../utils/retailpilot_articles");

/**
 * Daily pull of RetailPilot's article master into product_table and the
 * product hierarchy (RetailPilot replaces GoFrugal and Delium). New RetailPilot
 * items are created; existing ones get RetailPilot's name, preparation type,
 * manufacturer, department, category, subcategory and brand, plus purchase
 * return allowed and total shelf life in days (article attributes, read
 * from masterhub). See utils/retailpilot_articles.js for how ids are chosen.
 */
class RetailPilotArticleSync {
  /**
   * @param spectra runway client: the fallback route to the article master.
   * @param masterhub masterhub client: the owner of the articles, read
   *   first; also the article attributes (purchase return, shelf life).
   *   Without it the products come through runway and the two fields keep
   *   their values.
   */
  constructor(spectra, masterRepo, masterhub = null) {
    this.spectra = spectra;
    this.masterRepo = masterRepo;
    this.masterhub = masterhub;
    this.attributeSpectra = masterhub;
    this.running = false;
  }

  /**
   * @returns { code, productIdOf: Map<article id, product_id>, ...counts }
   *   productIdOf is what the stock sync keys batches on.
   */
  async run({ dryRun = false } = {}) {
    const configured = (c) => Boolean(c && c.isConfigured());
    if (!configured(this.masterhub) && !configured(this.spectra)) {
      return { code: 400, message: "RetailPilot is not configured (RETAILPILOT_SPECTRA_URL / RETAILPILOT_SPECTRA_KEY)" };
    }
    if (this.running) {
      return { code: 409, message: "A RetailPilot product sync is already running" };
    }
    this.running = true;
    try {
      const { articles, taxonomyRows, readFrom, masterhubError } = await this._readArticles();
      if (articles.length === 0) {
        return { code: 400, message: "RetailPilot returned no articles; nothing was changed." };
      }

      const productIdOf = A.resolveProductIds(
        articles,
        await this.masterRepo.getProductIdsByArticleId(),
        await this.masterRepo.getProductIdsByLegacyCode()
      );
      const taxonomy = A.taxonomyByArticle(taxonomyRows);
      const nodes = A.collectNodes(taxonomy);

      const hierarchy = {};
      for (const level of A.LEVEL_ORDER) {
        const rows = A.hierarchyRows(level, nodes[level]);
        const local = await this.masterRepo.getLocalHierarchy(level);
        const localNames = new Map(local.map((r) => [r.id, r.name]));
        const rpIds = new Set(rows.map((r) => r.id));
        hierarchy[level] = {
          retailpilot: rows.length,
          new_rows: rows.filter((r) => !localNames.has(r.id)).length,
          renamed: rows.filter((r) => localNames.has(r.id) && localNames.get(r.id) !== r.name).length,
          stale_old_rows: local.filter((r) => !rpIds.has(r.id)).length,
          _rows: rows,
        };
      }

      const products = A.productRows(articles, productIdOf, taxonomy);
      const attributes = await this._attributes();
      if (attributes.facts) {
        products.forEach((p) => {
          const f = attributes.facts.get(Number(p.retailpilot_article_id));
          if (!f) return;
          if (f.return_allowed !== null) p.purchase_return_allowed = f.return_allowed ? 1 : 0;
          if (f.shelf_life_days !== null) p.shelf_life_days = f.shelf_life_days;
        });
      }
      const existing = await this.masterRepo.existingProductIds(products.map((p) => p.product_id));
      const newProducts = products.filter((p) => !existing.has(p.product_id));

      const summary = {
        read_from: readFrom,
        ...(masterhubError ? { masterhub_error: masterhubError } : {}),
        articles: articles.length,
        products_existing: products.length - newProducts.length,
        products_new: newProducts.length,
        new_product_samples: newProducts.slice(0, 20).map((p) => ({ product_id: p.product_id, name: p.de_name })),
        attributes: attributes.summary(products),
        hierarchy: Object.fromEntries(
          Object.entries(hierarchy).map(([k, v]) => [k, { retailpilot: v.retailpilot, new_rows: v.new_rows, renamed: v.renamed, stale_old_rows: v.stale_old_rows }])
        ),
      };
      if (dryRun) return { code: 200, dry_run: true, productIdOf, ...summary };

      for (const level of A.LEVEL_ORDER) {
        await this.masterRepo.upsertHierarchy(level, hierarchy[level]._rows);
      }
      await this.masterRepo.upsertProducts(products);

      return { code: 200, productIdOf, ...summary };
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.RETAILPILOT_ARTICLE_SYNC",
        code: "USECASE.RETAILPILOT_ARTICLE_SYNC.RUN",
        description: err.toString(),
        category: "",
        ref: { dryRun },
      });
      throw err;
    } finally {
      this.running = false;
    }
  }
}

/**
 * Articles and their taxonomy: from masterhub's own address; if masterhub is
 * not configured, refuses or fails, the same tables through runway, so the
 * 6:00 product update still happens. read_from says which was used.
 */
RetailPilotArticleSync.prototype._readArticles = async function () {
  let masterhubError = null;
  if (this.masterhub && this.masterhub.isConfigured()) {
    try {
      const articles = await this.masterhub.queryAll(A.buildArticleQuery("masterhub"));
      const taxonomyRows = await this.masterhub.queryAll(A.buildTaxonomyQuery("masterhub"));
      if (articles.length) return { articles, taxonomyRows, readFrom: "masterhub" };
      masterhubError = "masterhub returned no articles";
    } catch (err) {
      masterhubError = (err && (err.spectraError || err.message)) || String(err);
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.RETAILPILOT_ARTICLE_SYNC",
        code: "USECASE.RETAILPILOT_ARTICLE_SYNC.MASTERHUB_READ",
        description: String(err),
        category: "",
        ref: {},
      });
    }
  } else {
    masterhubError = "masterhub not configured";
  }
  if (!this.spectra || !this.spectra.isConfigured()) {
    throw new Error(`Could not read articles from masterhub (${masterhubError}) and runway is not configured`);
  }
  const articles = await this.spectra.queryAll(A.buildArticleQuery("runway"));
  const taxonomyRows = await this.spectra.queryAll(A.buildTaxonomyQuery("runway"));
  return { articles, taxonomyRows, readFrom: "runway (fallback)", masterhubError };
};

RetailPilotArticleSync.prototype._attributes = async function () {
  const none = (error) => ({ facts: null, summary: () => ({ read: false, error }) });
  if (!this.attributeSpectra || !this.attributeSpectra.isConfigured()) return none("masterhub not configured");
  let raw;
  try {
    raw = await this.attributeSpectra.queryAll(A.ITEM_FACTS_QUERY, 5000);
  } catch (err) {
    // A refusal or outage keeps yesterday's values; the product sync goes on.
    logger.Log({
      level: logger.LEVEL.ERROR,
      component: "USECASE.RETAILPILOT_ARTICLE_SYNC",
      code: "USECASE.RETAILPILOT_ARTICLE_SYNC.ATTRIBUTES",
      description: err.toString(),
      category: "",
      ref: {},
    });
    return none(err.spectraError || err.message || String(err));
  }
  const { rows, mixed, skipped } = A.itemFactRows(raw);
  const facts = new Map(rows.map((r) => [r.article_id, r]));
  return {
    facts,
    summary: (products) => ({
      read: true,
      values: (raw || []).length,
      articles: rows.length,
      products_set: products.filter((p) => p.purchase_return_allowed !== undefined || p.shelf_life_days !== undefined).length,
      no_return: products.filter((p) => p.purchase_return_allowed === 0).length,
      with_shelf_life: products.filter((p) => p.shelf_life_days != null).length,
      stores_disagree: mixed,
      skipped,
    }),
  };
};

module.exports = (spectra, masterRepo, attributeSpectra) => new RetailPilotArticleSync(spectra, masterRepo, attributeSpectra);
