require("dotenv").config();

/**
 * RetailPilot (SPECTRA query API) settings for the purchase pull.
 *
 *   RETAILPILOT_SPECTRA_URL      base URL; requests go to <url>/spectra/query
 *   RETAILPILOT_SPECTRA_KEY      X-Authentication token
 *   RETAILPILOT_PRODUCT          X-Product header (default "runway")
 *   RETAILPILOT_SALES_SPECTRA_URL, RETAILPILOT_SALES_SPECTRA_KEY
 *                                the SPECTRA address and key for POS sales (bills),
 *                                read by Sales Reconciliation. A key of its own:
 *                                the purchase key's whitelist has no bill tables.
 *                                Unset, the purchase URL / key are used.
 *   salesProduct                 X-Product header for POS sales (bills), read by
 *                                Sales Reconciliation: always "Mandapam", the
 *                                product the bill tables belong to. Fixed, not an
 *                                env setting: a stale RETAILPILOT_SALES_PRODUCT
 *                                once sent these queries to runway.
 *   RETAILPILOT_PURCHASE_SYNC_ENABLED  the cron at 9:00, 14:00 and 17:00
 *                                Asia/Kolkata. ON unless set to "false".
 *   RETAILPILOT_PURCHASE_LOOKBACK_DAYS days re-read on every cron run (default 90)
 *   RETAILPILOT_DEBIT_NOTE_SYNC_ENABLED  the debit note pull at 9:00, 14:00
 *                                and 17:00 Asia/Kolkata. ON unless set to "false".
 *   RETAILPILOT_DEBIT_NOTE_LOOKBACK_DAYS days re-read on every debit note run
 *                                (default 90)
 *   RETAILPILOT_GRN_OUTLET_ID    the outlet whose RetailPilot purchases are the
 *                                GRN pages' GRNs (default 2, the warehouse)
 *   RETAILPILOT_STOCK_SYNC_ENABLED     the daily 6:00 Asia/Kolkata pull of batch
 *                                stock and prices into Offers V3 and the Price
 *                                Checker. ON unless set to "false".
 *   RETAILPILOT_MASTERHUB_SPECTRA_URL  masterhub's SPECTRA address (the
 *                                catalogue: articles, taxonomy, suppliers, tax).
 *                                Unset: RETAILPILOT_SPECTRA_URL with its last
 *                                path part (/runway) replaced by /masterhub -
 *                                each product has its own address. Same key.
 *   RETAILPILOT_ARTICLE_STORE_MASTER_ENABLED  the daily 5:45 Asia/Kolkata build
 *                                of the Article Store Master report. ON unless
 *                                set to "false".
 *
 * There are no defaults for the URL or key: without them the sync refuses
 * to run rather than calling anything. The RetailPilot store -> outlet map
 * is not configured here: it is Branch Master (outlets.retailpilot_id).
 */

const lookback = parseInt(process.env.RETAILPILOT_PURCHASE_LOOKBACK_DAYS, 10);
const debitNoteLookback = parseInt(process.env.RETAILPILOT_DEBIT_NOTE_LOOKBACK_DAYS, 10);

/** masterhub's address: given, else the runway address with /masterhub in place of its last part. */
function masterhubUrl(explicit, runway) {
  const clean = (v) => String(v || "").trim().replace(/\/+$/, "");
  if (clean(explicit)) return clean(explicit);
  const r = clean(runway);
  return r ? r.replace(/\/[^/]+$/, "/masterhub") : "";
}

module.exports = {
  baseUrl: (process.env.RETAILPILOT_SPECTRA_URL || "").replace(/\/+$/, ""),
  apiKey: process.env.RETAILPILOT_SPECTRA_KEY || "",
  product: process.env.RETAILPILOT_PRODUCT || "runway",
  salesBaseUrl: (process.env.RETAILPILOT_SALES_SPECTRA_URL || process.env.RETAILPILOT_SPECTRA_URL || "").replace(/\/+$/, ""),
  salesApiKey: process.env.RETAILPILOT_SALES_SPECTRA_KEY || process.env.RETAILPILOT_SPECTRA_KEY || "",
  salesProduct: "Mandapam",
  masterhubBaseUrl: masterhubUrl(process.env.RETAILPILOT_MASTERHUB_SPECTRA_URL, process.env.RETAILPILOT_SPECTRA_URL),
  masterhubProduct: "masterhub",
  articleStoreMasterEnabled:
    String(process.env.RETAILPILOT_ARTICLE_STORE_MASTER_ENABLED || "").toLowerCase() !== "false",
  purchaseSyncEnabled:
    String(process.env.RETAILPILOT_PURCHASE_SYNC_ENABLED || "").toLowerCase() !== "false",
  stockSyncEnabled:
    String(process.env.RETAILPILOT_STOCK_SYNC_ENABLED || "").toLowerCase() !== "false",
  grnSyncEnabled:
    String(process.env.RETAILPILOT_GRN_SYNC_ENABLED || "").toLowerCase() !== "false",
  grnOutletId: parseInt(process.env.RETAILPILOT_GRN_OUTLET_ID, 10) || 2,
  purchaseLookbackDays: Number.isInteger(lookback) && lookback >= 0 ? lookback : 90,
  supplierSyncEnabled:
    String(process.env.RETAILPILOT_SUPPLIER_SYNC_ENABLED || "").toLowerCase() !== "false",
  debitNoteSyncEnabled:
    String(process.env.RETAILPILOT_DEBIT_NOTE_SYNC_ENABLED || "").toLowerCase() !== "false",
  debitNoteLookbackDays:
    Number.isInteger(debitNoteLookback) && debitNoteLookback >= 0 ? debitNoteLookback : 90,
  pageSize: 2000,
  timeoutMs: 60000,
};
