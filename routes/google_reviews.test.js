/**
 * Google Reviews over HTTP, through the real auth, IP restriction, permission
 * and error middleware.
 *   node --test routes/google_reviews.test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const http = require("http");
const express = require("express");
const kit = require("../test_support/google_reviews");

global.isDev = global.isDev || (() => false);
const auth = require("../middlewares/auth");
const createPermissions = require("../middlewares/permissions");

async function server(t, { keys = [], branch = { status: 1, store_ids: [3] } } = {}) {
  const h = await kit.harness(kit.memoryRepo());
  const app = express();
  app.use(express.json());
  // Public paths go through the real auth; others get an identity directly.
  app.use((req, res, next) => {
    if (!req.headers["x-test-user"]) return auth(req, res, next);
    req.auth = { userId: 8, employeeId: 80, userType: 1, designationId: 5, storeId: 4 };
    req.decoded = { id: 8, employee_id: 80, user_type: 1, designation_id: 5, store_id: 4 };
    next();
  });
  app.use(require("../middlewares/ip_restriction")({ async getIpPolicy() { return { exempt: true }; } }));
  app.use("/google-reviews", require("./google_reviews")({
    usecase: h.uc,
    permissions: createPermissions({ async getPermissionById() { return keys.map((permission_key) => ({ permission_key })); } }),
    branchRepo: { async getActorBranches() { return branch; } },
  }).getRouter());
  app.use(require("../middlewares/errorHandler"));
  const s = http.createServer(app);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => s.close());
  const call = (method, path, body, { user = true, raw } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ port: s.address().port, host: "127.0.0.1", method, path: `/google-reviews${path}`,
      headers: { "content-type": "application/json", ...(user ? { "x-test-user": "1" } : {}) } }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => { let json = null; try { json = JSON.parse(d); } catch (e) { /* redirect */ } resolve({ status: res.statusCode, headers: res.headers, json }); });
    });
    req.on("error", reject);
    req.end(raw || (body === undefined ? undefined : JSON.stringify(body)));
  });
  return { h, call };
}

async function captured(fn) {
  const lines = [];
  const names = ["log", "warn", "error"];
  const real = names.map((n) => console[n]);
  const write = process.stdout.write;
  names.forEach((n) => { console[n] = (...a) => lines.push(require("util").inspect(a, { depth: 9 })); });
  process.stdout.write = (s, ...r) => { lines.push(String(s)); return write.call(process.stdout, s, ...r); };
  try { await fn(); } finally { names.forEach((n, i) => { console[n] = real[i]; }); process.stdout.write = write; }
  return lines.join("\n");
}

test("the callback is the only public path, and its code and state stay out of every log", async (t) => {
  const { call } = await server(t, { keys: ["manage_google_reviews"] });
  for (const p of ["/status", "/oauth/start", "/", "/oauth/callback/x"]) assert.strictEqual((await call("GET", p, undefined, { user: false })).json.code, 403, p);
  assert.strictEqual((await call("POST", "/oauth/callback", {}, { user: false })).json.code, 403);

  const start = await call("GET", "/oauth/start");
  const state = new URL(start.json.url).searchParams.get("state");
  const text = await captured(async () => {
    const bad = await call("GET", "/oauth/callback?code=CODE-IN-URL&state=STATE-IN-URL", undefined, { user: false });
    assert.strictEqual(bad.status, 302);
    assert.strictEqual(bad.headers.location, "https://dnds.co.in/google-reviews?connect_error=BAD_STATE");
    assert.strictEqual(bad.headers["cache-control"], "no-store");
    assert.strictEqual(bad.headers["referrer-policy"], "no-referrer");
    await call("GET", "/oauth/callback?code[]=CODE-IN-URL&state=STATE-IN-URL", undefined, { user: false });
    // The app's error handler logs addresses: a broken body must not leak this one.
    assert.strictEqual((await call("GET", "/oauth/callback?code=CODE-IN-URL&state=STATE-IN-URL", undefined, { user: false, raw: "{bad" })).status, 400);
    const ok = await call("GET", `/oauth/callback?code=CODE-IN-URL&state=${state}`, undefined, { user: false });
    assert.strictEqual(ok.headers.location, "https://dnds.co.in/google-reviews?connected=1");
  });
  assert.doesNotMatch(text, /CODE-IN-URL|STATE-IN-URL/);
  assert.ok(!text.includes(state));
});

test("reply_google_reviews alone is enough: all outlets, draft, edit, approve, skip", async (t) => {
  const { h, call } = await server(t, { keys: ["reply_google_reviews"], branch: null });
  h.google.add("locations/1", "A");
  h.google.add("locations/2", "B");
  await h.uc.sync();
  assert.strictEqual((await call("GET", "/")).json.count, 2);
  assert.strictEqual((await call("POST", "/A/draft", {})).json.code, 200);
  assert.strictEqual((await call("POST", "/B/draft", { text: "Typed" })).json.code, 200);
  const waiting = (await call("GET", "/?waiting=true")).json.items;
  assert.strictEqual(waiting.length, 2);
  const [b, a] = ["B", "A"].map((id) => waiting.find((i) => i.review_id === id).reply);
  assert.strictEqual((await call("PUT", `/replies/${b.reply_id}`, { text: "Edited" })).json.code, 200);
  assert.strictEqual((await call("POST", `/replies/${b.reply_id}/approve`, {})).status, 400, "the shown text is required");
  assert.strictEqual((await call("POST", `/replies/${b.reply_id}/approve`, { text: "Edited" })).json.status, "POSTED");
  assert.strictEqual((await call("POST", `/replies/${a.reply_id}/skip`)).json.code, 200);
  assert.strictEqual((await call("PUT", "/B/posted-reply", { text: "New" })).status, 400, "a confirmation is required");
  assert.strictEqual((await call("DELETE", "/B/posted-reply")).status, 400);
  assert.strictEqual((await call("DELETE", "/B/posted-reply?confirm=true")).json.code, 200);
  assert.strictEqual(h.google.writes.length, 2);
  for (const [m, p, body] of [["POST", "/sync", {}], ["GET", "/oauth/start"], ["PUT", "/locations/1", { outlet_id: 3 }]]) {
    assert.strictEqual((await call(m, p, body)).status, 403, p);
  }
});

test("view_google_reviews alone: own outlet, read only; the login's own store id is ignored", async (t) => {
  const { h, call } = await server(t, { keys: ["view_google_reviews"] }); // token says outlet 4, Employee Master says 3
  h.google.add("locations/1", "OUTLET4");
  h.google.add("locations/2", "OUTLET3");
  await h.uc.sync();
  assert.deepStrictEqual((await call("GET", "/")).json.items.map((i) => i.review_id), ["OUTLET3"]);
  assert.strictEqual((await call("GET", "/?outlet_id=4")).status, 403);
  assert.strictEqual((await call("GET", "/?waiting=true")).status, 403);
  assert.strictEqual((await call("GET", "/summary")).json.outlets.length, 1);
  for (const [m, p, b] of [["POST", "/OUTLET3/draft", {}], ["PUT", "/replies/1", { text: "x" }], ["POST", "/replies/1/approve", { text: "x" }],
    ["POST", "/replies/1/skip"], ["PUT", "/OUTLET3/posted-reply", { text: "x", confirm: true }], ["DELETE", "/OUTLET3/posted-reply?confirm=true"], ["POST", "/sync", {}]]) {
    assert.strictEqual((await call(m, p, b)).status, 403, p);
  }
});

test("no employee record or no branch is refused everywhere", async (t) => {
  for (const branch of [null, { status: 1, store_ids: [] }, { status: 0, store_ids: [3] }]) {
    const { call } = await server(t, { keys: ["view_google_reviews"], branch });
    for (const p of ["/", "/summary", "/status"]) assert.strictEqual((await call("GET", p)).status, 403, p);
  }
  const { call } = await server(t, { keys: [] });
  assert.strictEqual((await call("GET", "/")).status, 403);
});

test("bad input is refused", async (t) => {
  const { call } = await server(t, { keys: ["reply_google_reviews", "manage_google_reviews"] });
  for (const p of ["/?stars=9", "/?from_date=today", "/?limit=5000", "/?nope=1"]) assert.strictEqual((await call("GET", p)).status, 400, p);
  assert.strictEqual((await call("POST", "/a%2Fb/draft", {})).status, 400);
  assert.strictEqual((await call("PUT", "/locations/1", { outlet_id: "x" })).status, 400);
});
