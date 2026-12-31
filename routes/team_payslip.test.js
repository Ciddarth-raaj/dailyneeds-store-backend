/**
 * Team Payslips HTTP surface: the permission gate, the manager taken from the
 * login (never the request), two GETs and a download POST that writes nothing.
 *
 *   node --test routes/team_payslip.test.js
 */
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const express = require("express");
const http = require("http");

const P = require("../constants/hr_permissions");
const buildRoutes = require("./team_payslip");

const seen = { keys: [], calls: [] };
const permissions = {
  require: (key) => {
    seen.keys.push(key);
    return (req, res, next) => (req.headers["x-has-key"] === key ? next() : res.status(403).json({ code: 403 }));
  },
};
const usecase = {
  async list(args) {
    seen.calls.push(["list", args]);
    return { code: 200, employees: [] };
  },
  async download(args) {
    seen.calls.push(["download", args]);
    return { code: 200, files: [], skipped: [] };
  },
  async detail(args) {
    seen.calls.push(["detail", args]);
    if (args.employeeId === 999) {
      const err = new Error("Payslip not found");
      err.name = "NotFoundError";
      throw err;
    }
    return { code: 200, payslip: {} };
  },
};

let server;
let base;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.auth = { employeeId: 7, userId: 70 };
    next();
  });
  app.use("/", buildRoutes(usecase, permissions).getRouter());
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const get = (p, key = P.VIEW_TEAM_PAYSLIPS) => fetch(`${base}${p}`, { headers: key ? { "x-has-key": key } : {} });
const post = (p, body, key = P.VIEW_TEAM_PAYSLIPS) =>
  fetch(`${base}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "x-has-key": key } : {}) },
    body: JSON.stringify(body),
  });

describe("routes/team_payslip", () => {
  it("every route is gated on view_team_payslips", async () => {
    assert.deepEqual(seen.keys, [P.VIEW_TEAM_PAYSLIPS, P.VIEW_TEAM_PAYSLIPS, P.VIEW_TEAM_PAYSLIPS]);
    assert.equal((await post("/team/payslips/download", { year: 2026, month: 10, employee_ids: [101] }, null)).status, 403);
    assert.equal((await get("/team/payslips?year=2026&month=10", null)).status, 403);
    assert.equal((await get("/team/payslips/detail?year=2026&month=10&employee_id=101", null)).status, 403);
  });

  it("the manager is the caller's own employee, and responses are not cached", async () => {
    seen.calls.length = 0;
    const res = await get("/team/payslips/detail?year=2026&month=10&employee_id=101");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control"), /no-store/);
    assert.equal(seen.calls[0][1].managerEmployeeId, 7);
    assert.equal(seen.calls[0][1].viewerUserId, 70);
    assert.equal(seen.calls[0][1].employeeId, 101);
  });

  it("a request cannot name a manager or any other unknown field", async () => {
    seen.calls.length = 0;
    assert.equal((await get("/team/payslips?year=2026&month=10&manager_employee_id=8")).status, 400);
    assert.equal((await get("/team/payslips/detail?year=2026&month=10&employee_id=101&managerEmployeeId=8")).status, 400);
    assert.equal(seen.calls.length, 0);
  });

  it("not found is a 404", async () => {
    assert.equal((await get("/team/payslips/detail?year=2026&month=10&employee_id=999")).status, 404);
  });

  it("download takes the manager from the login, and a list of at most 25 ids", async () => {
    seen.calls.length = 0;
    const ok = await post("/team/payslips/download", { year: 2026, month: 10, employee_ids: [101, 102] });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("cache-control"), /no-store/);
    assert.deepEqual(seen.calls[0][1].employeeIds, [101, 102]);
    assert.equal(seen.calls[0][1].managerEmployeeId, 7);
    assert.equal(seen.calls[0][1].viewerUserId, 70);
    seen.calls.length = 0;
    const ids = Array.from({ length: 26 }, (_, i) => i + 1);
    assert.equal((await post("/team/payslips/download", { year: 2026, month: 10, employee_ids: ids })).status, 400);
    assert.equal((await post("/team/payslips/download", { year: 2026, month: 10, employee_ids: [] })).status, 400);
    assert.equal(
      (await post("/team/payslips/download", { year: 2026, month: 10, employee_ids: [101], manager_employee_id: 8 })).status,
      400
    );
    assert.equal(seen.calls.length, 0);
  });

  it("has exactly these three routes and no write of any kind", () => {
    const src = fs.readFileSync(path.join(__dirname, "team_payslip.js"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(!/router\.(put|patch|delete)\(/.test(code));
    assert.deepEqual(code.match(/router\.(get|post)\("[^"]+"/g), [
      'router.get("/team/payslips"',
      'router.get("/team/payslips/detail"',
      'router.post("/team/payslips/download"',
    ]);
  });
});
