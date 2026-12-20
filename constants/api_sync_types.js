/**
 * Distinct log types for POST sync/import API calls.
 * `match` is tested against req.baseUrl + req.path (Express mount path + route path).
 */
const API_SYNC_TYPES = [
  // Synker cron sync APIs
  {
    type: "product_sync",
    category: "sync",
    label: "Product Sync (RetailPilot)",
    match: "/product/sync",
  },
  // KEPT ON PURPOSE after the Digisme employee sync was removed
  // (docs/digisme-employee-sync-removal.md). No route and no cron produce
  // this type any more, so `match` can never fire again - but the historical
  // `api_sync_log` rows are the record of what that sync did, and the log
  // screen resolves their label through this list. Removing the entry would
  // leave those rows unlabelled.
  {
    type: "employee_sync",
    category: "sync",
    label: "Employee Sync",
    match: "/employee/sync",
  },
  {
    type: "stock_holding_report_sync",
    category: "sync",
    label: "Stock Holding Report Sync",
    match: "/stock-holding-report/sync",
  },
  // The DigiSME attendance API sync. `match` is a PATH THAT DOES NOT EXIST
  // and is not meant to: no route is exposed for either job (phase 1 is
  // cron-only, deliberately - no new externally callable surface until
  // something needs one). The entries are here because the API Sync Log
  // screen resolves a row's label through this list, and both jobs write
  // rows. A manual endpoint added later can mount on these same paths and
  // the logging will already be correct.
  {
    type: "digisme_attendance_live",
    category: "sync",
    label: "DigiSME Attendance (live)",
    match: "/attendance/digisme/live",
  },
  {
    type: "digisme_attendance_recovery",
    category: "sync",
    label: "DigiSME Attendance Recovery",
    match: "/attendance/digisme/recovery",
  },
  // The DAILY 06:55 automatic attendance recalculation
  // (usecase/attendance_daily_recalculation.js). Like the DigiSME entries,
  // `match` is a path no route exposes: the job is cron-only and writes its
  // own `api_sync_log` row (source 'cron', no employee), and this entry is
  // what gives that row its label on the API Sync Log screen.
  {
    type: "attendance_daily_recalculation",
    category: "sync",
    label: "Daily Attendance Recalculation",
    match: "/attendance/calculated/daily-recalculation",
  },
  // Bulk import APIs - the old GoFrugal feeds, ALL REMOVED (routes gone,
  // schedule rows deleted by 20270104120000-gofrugal-bulk-imports-removed).
  // `retired: true` entries stay only so historical api_sync_log rows keep
  // their label; they never match a request and cannot be scheduled again.
  {
    type: "purchase_bulk",
    retired: true,
    category: "bulk",
    label: "Purchase Bulk Import",
    match: "/purchase/bulk",
    server_script: "/home/delium/query_executor/query_exec.sh",
  },
  // Written by the 6:00 cron and by the RetailPilot Sync page's manual run,
  // both through apiSyncLogger.wrapCron when the run finishes. `match` is a
  // path no route serves on purpose: the manual endpoint answers before the
  // run ends, so logging its response would record a run that has not
  // happened yet.
  {
    type: "retailpilot_stock_sync",
    category: "sync",
    label: "RetailPilot Stock & Price Sync",
    match: "/retailpilot/stock-sync-run",
  },
  // The RetailPilot supplier sync (10:00 AM, 12:30 PM, 4:00 PM); logged the same way.
  {
    type: "retailpilot_supplier_sync",
    category: "sync",
    label: "RetailPilot Supplier Sync",
    match: "/retailpilot/supplier-sync-run",
  },
  // The 6:40 AM barcode copy (masterhub article_eans -> expiry_barcode) and
  // its manual run from the RetailPilot Sync page; logged the same way.
  {
    type: "expiry_barcode_sync",
    category: "sync",
    label: "RetailPilot Barcode Sync",
    match: "/retailpilot/barcode-sync-run",
  },
  // The 6:45 AM copy of masterhub purchase_return_allowed and
  // total_shelf_life_in_days -> item_retailpilot_facts, and its manual run
  // from the RetailPilot Sync page.
  {
    type: "expiry_return_sync",
    category: "sync",
    label: "RetailPilot Purchase Return & Shelf Life Sync",
    match: "/retailpilot/return-flag-sync-run",
  },
  // The 5:45 AM Article Store Master report build; logged the same way.
  {
    type: "article_store_master_report",
    category: "sync",
    label: "Article Store Master Report",
    match: "/retailpilot/article-store-master-run",
  },
  // The 15-minute GRN copy and its manual run; logged the same way.
  {
    type: "retailpilot_grn_sync",
    category: "sync",
    label: "RetailPilot GRN Sync",
    match: "/retailpilot/grn-sync-run",
  },
  {
    type: "retailpilot_purchase_sync",
    category: "sync",
    label: "RetailPilot Purchase Sync",
    match: "/purchase/retailpilot-sync",
  },
  {
    type: "retailpilot_debit_note_sync",
    category: "sync",
    label: "RetailPilot Debit Note Sync",
    match: "/debit-note/retailpilot-sync",
  },
  {
    type: "product_sales_bulk",
    retired: true,
    category: "bulk",
    label: "Product Sales Bulk",
    match: "/product-sales/bulk",
    server_script: "/home/delium/product-sales/run_query_wrapper.sh",
  },
  {
    type: "debit_note_bulk",
    retired: true,
    category: "bulk",
    label: "Debit Note Bulk Import",
    match: "/debit-note/bulk",
    server_script: "/home/delium/debit-note/debit_node.sh",
  },
  {
    type: "dead_stock_items_bulk",
    retired: true,
    category: "bulk",
    label: "Dead Stock Bulk Import",
    match: "/dead-stock-items/bulk",
    server_script: "/home/delium/cron-dnds/dead-stock/run_stock_query.sh",
  },
  {
    type: "product_distributors_hq_import",
    retired: true,
    category: "bulk",
    label: "HQ Distributor Import",
    match: "/product-distributors/bulk/hq-import",
    server_script: "/home/delium/cron-dnds/item-distributor/run_query.sh",
  },
  {
    type: "item_markupdown_bulk",
    retired: true,
    category: "bulk",
    label: "Item Markup/Down Bulk Import",
    match: "/item-markupdown/bulk",
    server_script: "/home/delium/cron-dnds/item-markdown/run_query.sh",
  },
  {
    type: "hq_offers_hdr_bulk",
    retired: true,
    category: "bulk",
    label: "HQ Offers Header Bulk",
    match: "/hq-offers/hdr/bulk",
    server_script: "/home/delium/cron-dnds/offers/run_query.sh",
  },
  {
    type: "hq_offers_products_bulk",
    retired: true,
    category: "bulk",
    label: "HQ Offers Products Bulk",
    match: "/hq-offers/products/bulk",
    server_script: "/home/delium/cron-dnds/offers/run_query.sh",
  },
  {
    type: "hq_offers_issue_bulk",
    retired: true,
    category: "bulk",
    label: "HQ Offers Issue Bulk",
    match: "/hq-offers/issue/bulk",
    server_script: "/home/delium/cron-dnds/offers/run_query.sh",
  },
];

const TYPE_BY_MATCH = API_SYNC_TYPES.filter((item) => !item.retired).reduce((acc, item) => {
  acc[item.match] = item;
  return acc;
}, {});

const TYPE_BY_LOG_TYPE = API_SYNC_TYPES.reduce((acc, item) => {
  acc[item.type] = item;
  return acc;
}, {});

function resolveLogType(method, fullPath) {
  if (method !== "POST") return null;
  const normalized = fullPath.split("?")[0].replace(/\/+$/, "") || "/";
  if (TYPE_BY_MATCH[normalized]) return TYPE_BY_MATCH[normalized];
  return null;
}

module.exports = {
  API_SYNC_TYPES,
  TYPE_BY_LOG_TYPE,
  resolveLogType,
};
