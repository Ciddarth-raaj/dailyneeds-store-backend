/**
 * GoFrugal is retired for good: RetailPilot replaced it. An outside script
 * still pushes into these endpoints; by the owner's decision every such feed
 * is refused here with 410 and nothing is saved. There is no switch to let
 * them back in, and the /gofrugal-synker routes no longer exist.
 *
 * Runs before the body parser, so a refused upload is never read into memory.
 * The refusals are therefore not in the API Sync Log; nginx's access log has
 * them.
 */
// The bulk feeds themselves (POST /purchase/bulk, /product-sales/bulk,
// /debit-note/bulk, /dead-stock-items/bulk, /item-markupdown/bulk,
// /product-distributors/bulk/hq-import, /hq-offers/{hdr,products,issue}/bulk)
// were removed outright: no route serves them, so a script still calling
// gets 404 and nothing is logged.
const RETIRED = [
  ["POST", "/gofrugal-synker/sync"],
  ["DELETE", "/gofrugal-synker/table"],
  // The stock holding report's pull from the old Delium/GoFrugal API.
  ["POST", "/stock-holding-report/sync"],
];

const MSG = "GoFrugal is retired - this feed is switched off; data comes from RetailPilot";

const normalise = (p) => String(p || "").split("?")[0].replace(/\/+$/, "").toLowerCase();

function isRetired(method, path) {
  const m = String(method || "").toUpperCase();
  const p = normalise(path);
  return RETIRED.some(([rm, rp]) => rm === m && rp === p);
}

function create() {
  return (req, res, next) => {
    if (!isRetired(req.method, req.originalUrl || req.url)) return next();
    res.status(410).json({ code: 410, msg: MSG });
  };
}

module.exports = { RETIRED, MSG, isRetired, create };
