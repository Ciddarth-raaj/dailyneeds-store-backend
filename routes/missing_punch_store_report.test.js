/**
 *   node --test routes/missing_punch_store_report.test.js
 */
const { it } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const build = require("./missing_punch_store_report");

async function post(report, user_type, options) {
  const app = express();
  app.use((req, res, next) => {
    if (user_type) req.decoded = { user_type };
    next();
  });
  app.use("/", build(report, options).getRouter());
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/attendance/missing-punch-store-report/send`, { method: "POST" });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

it("only an administrator can send", async () => {
  let runs = 0;
  const report = { run: async () => { runs += 1; return { code: 200, msg: "Sent to 6 of 6", sent: ["ECR"], row_count: 9 }; } };
  assert.equal((await post(report, null)).status, 401);
  assert.equal((await post(report, 1)).status, 403);
  assert.equal(runs, 0);
  const ok = await post(report, 2);
  assert.deepEqual(ok, { status: 200, body: { code: 200, msg: "Sent to 6 of 6", sent: ["ECR"], row_count: 9 } });
  assert.equal(runs, 1);
});

it("a missed store comes back with its reason", async () => {
  const r = await post({ run: async () => ({ code: 502, msg: "ECR: chat not found", sent: [] }) }, 2);
  assert.equal(r.status, 200);
  assert.equal(r.body.code, 502);
  assert.match(r.body.msg, /ECR: chat not found/);
});

it("a slow send answers 202 instead of timing out", async () => {
  let done;
  const r = await post({ run: () => new Promise((resolve) => { done = resolve; }) }, 2, { answerWithinMs: 20 });
  assert.equal(r.body.code, 202);
  done({ code: 200 });
});
