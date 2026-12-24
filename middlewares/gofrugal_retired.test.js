/**
 * GoFrugal's feeds are refused; everything else, RetailPilot's syncs
 * included, goes through.
 *
 *   node --test middlewares/gofrugal_retired.test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { isRetired, create, RETIRED } = require("./gofrugal_retired");

function call(mw, method, url) {
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  let passed = false;
  mw({ method, originalUrl: url, url }, res, () => { passed = true; });
  return { passed, res };
}

test("every GoFrugal feed is refused with 410 and never reaches its route", () => {
  const mw = create();
  for (const [method, p] of RETIRED) {
    const { passed, res } = call(mw, method, p);
    assert.equal(passed, false, p);
    assert.equal(res.statusCode, 410, p);
    assert.equal(res.body.code, 410);
  }
  assert.equal(call(mw, "POST", "/gofrugal-synker/sync/?x=1").res.statusCode, 410, "trailing slash and query");
  assert.equal(call(mw, "POST", "/GoFrugal-Synker/Sync").res.statusCode, 410, "case");
});

test("RetailPilot syncs, reads and the rest still go through", () => {
  const mw = create();
  for (const [m, p] of [
    ["POST", "/purchase/retailpilot-sync"],
    ["POST", "/product-distributors/retailpilot-sync"],
    ["POST", "/product/sync"],
    ["GET", "/purchase/bulk"],
    ["GET", "/stock-holding-report"],
    ["POST", "/product-distributors/bulk/holding-days"],
  ]) {
    assert.equal(call(mw, m, p).passed, true, `${m} ${p}`);
  }
  assert.equal(isRetired("POST", "/purchase"), false);
});

test("the removed bulk feeds are not routed at all", () => {
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.doesNotMatch(server, /routes\/product_sales"|routes\/item_markupdown"/);
  for (const [file, route] of [
    ["purchase", "/bulk"], ["debit_note", "/bulk"], ["dead_stock_items", "/bulk"],
    ["product_distributors", "/bulk/hq-import"],
    ["hq_offers", "/hdr/bulk"], ["hq_offers", "/products/bulk"], ["hq_offers", "/issue/bulk"],
  ]) {
    const src = fs.readFileSync(path.join(__dirname, "..", "routes", `${file}.js`), "utf8");
    assert.ok(!src.includes(`router.post("${route}"`), `${file} ${route}`);
  }
});

test("no environment switch lets the feeds back in", () => {
  process.env.GOFRUGAL_FEEDS_BLOCKED = "false";
  try {
    assert.equal(call(create(), "POST", "/gofrugal-synker/sync").res.statusCode, 410);
  } finally {
    delete process.env.GOFRUGAL_FEEDS_BLOCKED;
  }
});

test("wired before the body parser; the synker route and the Delium stock holding cron are gone", () => {
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const corsAt = server.indexOf('app.use(require("cors")())');
  const blockAt = server.indexOf('app.use(require("./middlewares/gofrugal_retired").create())');
  const bodyAt = server.indexOf("bodyParser.json({");
  assert.ok(corsAt > 0 && blockAt > corsAt && bodyAt > blockAt);
  assert.doesNotMatch(server, /gofrugal_synker|gofrugal-synker/);
  const synker = fs.readFileSync(path.join(__dirname, "..", "services", "synker.js"), "utf8");
  assert.doesNotMatch(synker, /register\(\s*"stock_holding_report_sync"/);
});

test("a large refused upload is answered 410 without being parsed, and the connection is reusable", async () => {
  const express = require("express");
  const http = require("node:http");
  const app = express();
  let parsed = 0;
  app.use(create());
  app.use(require("body-parser").json({ limit: "120mb", verify: () => { parsed += 1; } }));
  app.post("/other", (req, res) => res.json({ n: req.body.n }));
  const srv = app.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const post = (url, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: srv.address().port, path: url, method: "POST", agent,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      let s = ""; res.on("data", (d) => { s += d; }); res.on("end", () => resolve({ status: res.statusCode, body: s }));
    });
    req.on("error", reject);
    req.end(body);
  });
  try {
    const big = JSON.stringify({ table_name: "t", table_items: ["x".repeat(20 * 1024 * 1024)] });
    assert.equal((await post("/gofrugal-synker/sync", big)).status, 410);
    assert.equal(parsed, 0);
    assert.deepEqual(await post("/other", '{"n":1}'), { status: 200, body: '{"n":1}' });
    assert.equal(parsed, 1);
  } finally {
    agent.destroy();
    srv.close();
  }
});
