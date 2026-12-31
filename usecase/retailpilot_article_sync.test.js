/**
 * Product sync: purchase return and shelf life from RetailPilot article
 * attributes (masterhub derived.article_store_attributes).
 *
 *   node --test usecase/retailpilot_article_sync.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const A = require("../utils/retailpilot_articles");
const buildSync = require("./retailpilot_article_sync");

const R = (id, attr, v) => ({ article_id: id, store_id: "s", attr_id: attr, attr_value: v });
const RET = "purchase_return_allowed";
const LIFE = "total_shelf_life_in_days";

describe("itemFactRows", () => {
  it("one row per article; disagreeing stores mean no return and the shorter life; junk skipped", () => {
    const r = A.itemFactRows([
      R("10", RET, "true"), R("10", RET, "false"), R("10", LIFE, "365"),
      R("11", RET, "TRUE"), R("11", LIFE, "180"), R("11", LIFE, "90"),
      R("12", LIFE, "45"),
      R("13", RET, "maybe"), R("13", LIFE, "-4"),
      R("x", RET, "true"),
    ]);
    assert.deepEqual(r.rows, [
      { article_id: 10, return_allowed: false, shelf_life_days: 365 },
      { article_id: 11, return_allowed: true, shelf_life_days: 90 },
      { article_id: 12, return_allowed: null, shelf_life_days: 45 },
    ]);
    assert.equal(r.mixed, 2);
    assert.equal(r.skipped, 3);
  });
  it("reads the two attributes only", () => {
    assert.match(A.ITEM_FACTS_QUERY, /FROM derived\.article_store_attributes a\s+WHERE a\.attr_id IN \('purchase_return_allowed', 'total_shelf_life_in_days'\)/);
  });
});

describe("product sync: masterhub first, purchase return and shelf life", () => {
  // Article 1 keeps its old item code 33097; article 2 is item 2.
  const articles = [
    { article_id: 1, external_id: "33097", article_name: "gold winner oil 1l", preparation_type: "trade_as_is" },
    { article_id: 2, external_id: null, article_name: "amul taaza 500ml", preparation_type: "trade_as_is" },
  ];
  const repo = () => {
    const r = { written: null };
    r.getProductIdsByArticleId = async () => new Map([[1, 33097]]);
    r.getProductIdsByLegacyCode = async () => new Map();
    r.getLocalHierarchy = async () => [];
    r.upsertHierarchy = async () => {};
    r.existingProductIds = async () => new Set([33097, 2]);
    r.upsertProducts = async (rows) => (r.written = rows);
    return r;
  };
  /** A SPECTRA stub; `refuse` = a regex of queries it refuses (whitelist_violation). */
  const client = ({ attributes = [], refuse = null, name }) => {
    const c = { name, queries: [], isConfigured: () => true };
    c.queryAll = async (q) => {
      c.queries.push(q);
      if (refuse && refuse.test(q)) throw Object.assign(new Error("not available"), { spectraError: "whitelist_violation" });
      if (/article_store_attributes/.test(q)) return attributes;
      if (/article_taxonomy/.test(q)) return [];
      return articles;
    };
    return c;
  };

  it("reads the articles from masterhub's own tables, not through runway", async () => {
    const runway = client({ name: "runway" });
    const masterhub = client({ name: "masterhub" });
    const out = await buildSync(runway, repo(), masterhub).run();
    assert.equal(out.read_from, "masterhub");
    assert.equal(runway.queries.length, 0);
    assert.match(masterhub.queries[0], /FROM public\.articles/);
    assert.match(masterhub.queries[1], /FROM derived\.article_taxonomy t\s+JOIN derived\.hierarchy_master h/);
  });

  it("falls back to runway (masterhub.* tables) when masterhub refuses, and says so", async () => {
    const runway = client({ name: "runway" });
    const masterhub = client({ name: "masterhub", refuse: /public\.articles/ });
    const rp = repo();
    const out = await buildSync(runway, rp, masterhub).run();
    assert.equal(out.code, 200);
    assert.equal(out.read_from, "runway (fallback)");
    assert.equal(out.masterhub_error, "whitelist_violation");
    assert.match(runway.queries[0], /FROM masterhub\.articles/);
    assert.equal(rp.written.length, 2);
  });

  it("matches attributes by article id, so an item with an old code gets its own values", async () => {
    const rp = repo();
    const masterhub = client({ name: "masterhub", attributes: [R(1, RET, "false"), R(1, LIFE, "365"), R(2, RET, "true")] });
    const out = await buildSync(client({ name: "runway" }), rp, masterhub).run();
    assert.equal(out.code, 200);
    const by = new Map(rp.written.map((p) => [p.product_id, p]));
    assert.equal(by.get(33097).purchase_return_allowed, 0);
    assert.equal(by.get(33097).shelf_life_days, 365);
    assert.equal(by.get(2).purchase_return_allowed, 1);
    assert.equal(by.get(2).shelf_life_days, undefined, "no value: the stored one is kept");
    assert.equal(out.attributes.no_return, 1);
    assert.equal(out.attributes.with_shelf_life, 1);
  });

  it("an attribute refusal does not stop the product sync; the two fields are left as they are", async () => {
    const rp = repo();
    const masterhub = client({ name: "masterhub", refuse: /article_store_attributes/ });
    const out = await buildSync(client({ name: "runway" }), rp, masterhub).run();
    assert.equal(out.code, 200);
    assert.equal(rp.written.length, 2);
    assert.ok(rp.written.every((p) => p.purchase_return_allowed === undefined && p.shelf_life_days === undefined));
    assert.deepEqual(out.attributes, { read: false, error: "whitelist_violation" });
  });
});
