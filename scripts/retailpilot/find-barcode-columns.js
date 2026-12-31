#!/usr/bin/env node
/**
 * READ-ONLY: where does RetailPilot (masterhub) keep article barcodes?
 *
 *   node scripts/retailpilot/find-barcode-columns.js
 *
 * Asks masterhub's SPECTRA for every column whose name looks like a barcode
 * (barcode, ean, gtin, upc), and prints the columns of public.articles with
 * one sample row. Use the answer to set EXPIRY_BARCODE_TABLE,
 * EXPIRY_BARCODE_ARTICLE_COLUMN and EXPIRY_BARCODE_COLUMN in .env (see
 * config/expiry_log.js), then run the sync once by hand:
 *   POST /expiry-log/barcode-sync  (or wait for the 6:40 run).
 *
 * Only SELECTs are sent; nothing is written anywhere. SPECTRA may refuse
 * information_schema (whitelist_violation) - the sample row is printed
 * either way.
 */
const config = require("../../config/retailpilot");

const masterhub = require("../../services/retailpilot_spectra")({
  ...config,
  baseUrl: config.masterhubBaseUrl,
  product: config.masterhubProduct,
});

const COLUMNS_QUERY = `
SELECT table_schema, table_name, column_name, data_type
FROM information_schema.columns
WHERE column_name ILIKE '%barcode%' OR column_name ILIKE '%ean%'
   OR column_name ILIKE '%gtin%' OR column_name ILIKE '%upc%'
ORDER BY table_schema, table_name, column_name
`;

const SAMPLE_QUERY = `
SELECT a.*
FROM public.articles a
ORDER BY a.slug
`;

(async () => {
  if (!masterhub.isConfigured()) {
    console.error("RetailPilot is not configured (RETAILPILOT_SPECTRA_URL / RETAILPILOT_SPECTRA_KEY).");
    process.exit(2);
  }
  try {
    const cols = await masterhub.queryAll(COLUMNS_QUERY, 5);
    console.log(`Columns that look like barcodes (${cols.length}):`);
    cols.forEach((c) => console.log(`  ${c.table_schema}.${c.table_name}.${c.column_name}  (${c.data_type})`));
  } catch (err) {
    console.log(`information_schema not available: ${err.spectraError || err.status || ""} ${err.message}`);
  }
  try {
    const rows = await masterhub.queryAll(SAMPLE_QUERY, 1);
    const first = rows[0] || {};
    console.log("\npublic.articles columns, first row:");
    Object.keys(first).forEach((k) => console.log(`  ${k} = ${JSON.stringify(first[k])}`));
  } catch (err) {
    console.log(`public.articles sample failed: ${err.spectraError || err.status || ""} ${err.message}`);
  }
})();
