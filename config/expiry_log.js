require("dotenv").config();

/**
 * Expiry log settings.
 *
 *   EXPIRY_LOG_NEAR_DAYS          near-expiry window in days (default 45, a
 *                                 placeholder until confirmed; per-category
 *                                 windows come later)
 *   EXPIRY_BARCODE_TABLE          masterhub table holding article barcodes,
 *                                 e.g. public.article_barcodes. Find it with
 *                                 scripts/retailpilot/find-barcode-columns.js
 *   EXPIRY_BARCODE_ARTICLE_COLUMN its article id column (matches articles.slug)
 *   EXPIRY_BARCODE_COLUMN         its barcode column
 *   EXPIRY_BARCODE_SYNC_ENABLED   the daily 6:40 Asia/Kolkata copy into
 *                                 expiry_barcode. ON once the three names
 *                                 above are set, unless set to "false".
 *
 * Without the barcode source, scanning finds nothing and staff search the
 * item master by name instead; everything else works.
 */
const near = parseInt(process.env.EXPIRY_LOG_NEAR_DAYS, 10);

const barcodeSource = {
  table: process.env.EXPIRY_BARCODE_TABLE || "",
  articleColumn: process.env.EXPIRY_BARCODE_ARTICLE_COLUMN || "",
  barcodeColumn: process.env.EXPIRY_BARCODE_COLUMN || "",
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
