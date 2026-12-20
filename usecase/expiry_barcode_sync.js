const logger = require("../utils/logger");
const E = require("../utils/expiry_log");

/**
 * Daily copy of RetailPilot's article barcodes (masterhub) into the local
 * expiry_barcode table, so a scan is one indexed lookup and still works
 * when RetailPilot is slow or down. Read from RetailPilot, written only to
 * expiry_barcode: never to the item master or the RetailPilot sync tables.
 */
/** Share of barcode articles that must be in the item master to write. */
const MIN_MATCH = 0.5;

class ExpiryBarcodeSync {
  constructor(masterhub, repo, source) {
    this.masterhub = masterhub;
    this.repo = repo;
    this.source = source;
    this.running = null;
  }

  run(options = {}) {
    if (this.running) return Promise.resolve({ code: 409, msg: "A barcode sync is already running" });
    this.running = this._run(options).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async _run({ dryRun = false } = {}) {
    const query = E.buildBarcodeQuery(this.source || {});
    if (!query) {
      return {
        code: 400,
        msg: "Barcode source not configured (EXPIRY_BARCODE_TABLE / EXPIRY_BARCODE_ARTICLE_COLUMN / EXPIRY_BARCODE_COLUMN)",
      };
    }
    if (!this.masterhub.isConfigured()) {
      return { code: 400, msg: "RetailPilot is not configured" };
    }
    try {
      const rows = E.barcodeRows(await this.masterhub.queryAll(query, 5000));
      // An empty answer is a problem upstream, not "every barcode is gone":
      // keep yesterday's copy rather than emptying the lookup.
      if (rows.length === 0) {
        return { code: 400, msg: "RetailPilot returned no barcodes; the local copy was kept." };
      }
      // The barcodes' article ids must be the item master's product ids
      // (RetailPilot article slugs). If most are not, the id is something
      // else: write nothing rather than a table of wrong matches.
      const ids = [...new Set(rows.map((r) => r.product_id))];
      const known = await this.repo.knownProductIds(ids);
      const check = {
        row_count: rows.length,
        barcodes: rows.length,
        articles: ids.length,
        articles_in_master: known.size,
        not_in_master_sample: ids.filter((id) => !known.has(id)).slice(0, 10),
      };
      if (known.size < ids.length * MIN_MATCH) {
        return {
          code: 422,
          msg: `Only ${known.size} of ${ids.length} barcode articles are in the item master: the article id does not look like the item code. Nothing was written.`,
          ...check,
        };
      }
      if (dryRun) return { code: 200, dryRun: true, ...check };
      // Whole seconds: synced_at is a DATETIME, and a stored value rounded
      // down from .3s would otherwise look older than this run and be deleted.
      const syncedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
      await this.repo.upsertBarcodes(rows, syncedAt);
      const removed = await this.repo.deleteBarcodesBefore(syncedAt);
      return { code: 200, ...check, removed };
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.EXPIRY_BARCODE_SYNC",
        code: "USECASE.EXPIRY_BARCODE_SYNC.RUN",
        description: err.toString(),
        category: "",
        ref: {},
      });
      return { code: 500, msg: err.message || String(err) };
    }
  }
}

module.exports = (masterhub, repo, source) => new ExpiryBarcodeSync(masterhub, repo, source);
