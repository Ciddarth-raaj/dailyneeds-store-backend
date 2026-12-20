const logger = require("../utils/logger");
const E = require("../utils/expiry_log");

/**
 * Daily copy of RetailPilot's purchase_return_allowed article attribute
 * (masterhub derived.article_store_attributes) into item_return_flag, one
 * row per item, for the "no return" stamp on Expiry Capture and the Expiry
 * Log. Read from RetailPilot, written only to item_return_flag.
 */
const MIN_MATCH = 0.5;

class ExpiryReturnSync {
  constructor(client, repo) {
    this.client = client;
    this.repo = repo;
    this.running = null;
  }

  run(options = {}) {
    if (this.running) return Promise.resolve({ code: 409, msg: "A return flag sync is already running" });
    this.running = this._run(options).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async _run({ dryRun = false } = {}) {
    if (!this.client || !this.client.isConfigured()) return { code: 400, msg: "RetailPilot (masterhub) is not configured" };
    try {
      let raw;
      try {
        raw = await this.client.queryAll(E.RETURN_FLAG_QUERY, 5000);
      } catch (err) {
        if (err && err.spectraError === "whitelist_violation") {
          return { code: 400, msg: "RetailPilot does not let our key read derived.article_store_attributes. Ask RetailPilot to allow it for the DNDS SPECTRA key." };
        }
        throw err;
      }
      const { rows, mixed, skipped } = E.returnFlagRows(raw);
      // Nothing back is a problem upstream: keep yesterday's flags.
      if (!rows.length) return { code: 400, msg: "RetailPilot returned no purchase return values; the local copy was kept." };
      const known = await this.repo.knownProductIds(rows.map((r) => r.product_id));
      const inMaster = rows.filter((r) => known.has(r.product_id));
      const check = {
        row_count: inMaster.length,
        values_read: (raw || []).length,
        items: rows.length,
        items_in_master: inMaster.length,
        no_return: inMaster.filter((r) => !r.return_allowed).length,
        stores_disagree: mixed,
        skipped,
      };
      if (inMaster.length < rows.length * MIN_MATCH) {
        return { code: 422, msg: `Only ${inMaster.length} of ${rows.length} items are in the item master. Nothing was written.`, ...check };
      }
      if (dryRun) return { code: 200, dryRun: true, ...check };
      const syncedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
      await this.repo.upsertReturnFlags(inMaster, syncedAt);
      const removed = await this.repo.deleteReturnFlagsBefore(syncedAt);
      return { code: 200, ...check, removed };
    } catch (err) {
      logger.Log({
        level: logger.LEVEL.ERROR,
        component: "USECASE.EXPIRY_RETURN_SYNC",
        code: "USECASE.EXPIRY_RETURN_SYNC.RUN",
        description: err.toString(),
        category: "",
        ref: {},
      });
      return { code: 500, msg: err.message || String(err) };
    }
  }
}

module.exports = (client, repo) => new ExpiryReturnSync(client, repo);
