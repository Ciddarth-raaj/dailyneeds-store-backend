require("dotenv").config();

/**
 * Expiry log settings.
 *
 *   EXPIRY_LOG_NEAR_DAYS          near-expiry window in days (default 45, a
 *                                 placeholder until confirmed; per-category
 *                                 windows come later)
 *   EXPIRY_BARCODE_TABLE          masterhub table holding article barcodes
 *                                 (default public.article_eans)
 *   EXPIRY_BARCODE_ARTICLE_COLUMN its article id column (default article_id)
 *   EXPIRY_BARCODE_COLUMN         its barcode column (default ean)
 *   EXPIRY_BARCODE_ENABLED_COLUMN only rows where this is true (default
 *                                 enabled; set empty for none)
 *   EXPIRY_BARCODE_SYNC_ENABLED   the daily 6:40 Asia/Kolkata copy into
 *                                 expiry_barcode. ON unless set to "false".
 */
const near = parseInt(process.env.EXPIRY_LOG_NEAR_DAYS, 10);

// Default: masterhub public.article_eans (one row per barcode, retired
// codes have enabled = false). The env names override it if RetailPilot
// ever moves them.
const barcodeSource = {
  table: process.env.EXPIRY_BARCODE_TABLE || "public.article_eans",
  articleColumn: process.env.EXPIRY_BARCODE_ARTICLE_COLUMN || "article_id",
  barcodeColumn: process.env.EXPIRY_BARCODE_COLUMN || "ean",
  enabledColumn:
    process.env.EXPIRY_BARCODE_ENABLED_COLUMN !== undefined ? process.env.EXPIRY_BARCODE_ENABLED_COLUMN : "enabled",
};
const barcodeSourceSet = Boolean(
  barcodeSource.table && barcodeSource.articleColumn && barcodeSource.barcodeColumn
);

module.exports = {
  nearExpiryDays: Number.isInteger(near) && near > 0 ? near : 45,
  barcodeSource,
  barcodeSyncEnabled:
    barcodeSourceSet &&
    String(process.env.EXPIRY_BARCODE_SYNC_ENABLED || "").toLowerCase() !== "false",
};
