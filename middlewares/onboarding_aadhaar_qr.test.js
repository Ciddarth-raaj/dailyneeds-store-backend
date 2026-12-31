/**
 * ADD EMPLOYEE'S AADHAAR QR CHECK: A STORE MANAGER CAN RUN IT.
 *
 *   node --test middlewares/onboarding_aadhaar_qr.test.js
 *
 * `POST /hr/aadhaar/qr-verify` sat under the master router's blanket
 * `guardWrite`, so the `aadhaar_number` in its body demanded
 * `edit_employee_sensitive` on top of `employee_create`. Managers hold only
 * the second, and Add Employee ended at Verify with "You do not have
 * permission to perform this action". The routers are mounted here in the
 * same order server.js mounts them.
 *
 * NO REAL AADHAAR NUMBER APPEARS IN THIS FILE.
 */
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dnds-onb-qr-"));
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
fs.writeFileSync(path.join(dir, "priv.key"), privateKey);
fs.writeFileSync(path.join(dir, "pub.key"), publicKey);
process.env.JWT_PRIVATE_KEY_PATH = path.join(dir, "priv.key");
process.env.JWT_PUBLIC_KEYS = JSON.stringify({ legacy: path.join(dir, "pub.key") });
process.env.JWT_ACTIVE_KID = "legacy";
process.env.JWT_LEGACY_KID = "legacy";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const bodyParser = require("body-parser");

const auth = require("./auth");
const buildPermissions = require("./permissions");
const buildSensitive = require("./sensitive");
const buildBranchScope = require("./employee_branch_scope");
const { branchRepo } = require("../test_support/employee_branch_scope");
const jwtService = require("../services/jwt");
const P = require("../constants/hr_permissions");

const D = { MANAGER: 11, HR: 12, VIEW_ONLY: 13 };
const GRANTS = {
  // Store manager: can hire, cannot write salary/bank/PAN/PF/ESI.
  [D.MANAGER]: [P.VIEW_EMPLOYEES, P.EMPLOYEE_CREATE, P.EMPLOYEE_EDIT, P.VIEW_EMPLOYEE_AADHAAR],
  [D.HR]: [P.VIEW_EMPLOYEES, P.EMPLOYEE_CREATE, P.EMPLOYEE_EDIT, P.EDIT_EMPLOYEE_SENSITIVE],
  [D.VIEW_ONLY]: [P.VIEW_EMPLOYEES],
};

let lastQr = null;
const aadhaarUsecase = {
  async verifyQr(body, opts) {
    lastQr = { body, opts };
    return { code: 200, verification_id: 77, aadhaar_last4: "0000", next_action: "create" };
  },
};
const usecase = {};

let server, port;
before(async () => {
  const permissions = buildPermissions({
    getPermissionById: async (id) => (GRANTS[id] || []).map((permission_key) => ({ permission_key, is_active: 1 })),
  });
  const sensitive = buildSensitive(permissions);
  const branchScope = buildBranchScope(permissions, branchRepo([]));
  const app = express();
  app.use(bodyParser.json());
  app.use(
    auth.create({
      userUsecase: {
        getSessionState: async (userId) => ({
          user_id: userId, employee_id: userId, status: 1,
          token_valid_from: null, is_system_account: 0, employee_status: 1,
        }),
      },
    })
  );
  app.use(
    "/hr",
    require("../routes/employee_aadhaar_verification")(usecase, aadhaarUsecase, permissions, sensitive, branchScope).getRouter()
  );
  app.use(
    "/hr",
    require("../routes/employee_master")(usecase, permissions, sensitive, aadhaarUsecase, null, null, null, branchScope).getRouter()
  );
  server = await new Promise((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  port = server.address().port;
});
after(() => server && server.close());

const tokenFor = (id, designationId) =>
  jwtService.sign({ auth_ver: 2, sub: String(id), id, employee_id: id, user_type: 1, designation_id: designationId, store_id: 1 }, "1d");

const post = async (url, token, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method: "POST",
    headers: { "x-access-token": await token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { json = null; }
  return { status: res.status, body: json, text };
};

const BODY = { aadhaar_number: "999999999999", consent_given: true, qr_data: "synthetic" };

describe("POST /hr/aadhaar/qr-verify", () => {
  it("a store manager (employee_create, no edit_employee_sensitive) can verify", async () => {
    lastQr = null;
    const res = await post("/hr/aadhaar/qr-verify", tokenFor(101, D.MANAGER), BODY);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.code, 200, res.text);
    assert.equal(res.body.verification_id, 77);
    assert.equal(lastQr.opts.actorEmployeeId, 101);
  });

  it("HR still can", async () => {
    const res = await post("/hr/aadhaar/qr-verify", tokenFor(100, D.HR), BODY);
    assert.equal(res.body.code, 200, res.text);
  });

  it("without employee_create it is refused, and the usecase is never reached", async () => {
    lastQr = null;
    const res = await post("/hr/aadhaar/qr-verify", tokenFor(102, D.VIEW_ONLY), BODY);
    assert.ok(res.status === 403 || (res.body && res.body.code === 403), res.text);
    assert.equal(lastQr, null);
  });

  it("no other sensitive field can ride along", async () => {
    lastQr = null;
    const res = await post("/hr/aadhaar/qr-verify", tokenFor(101, D.MANAGER), { ...BODY, salary: 99999 });
    assert.equal(res.body.code, 422, res.text);
    assert.equal(lastQr, null);
  });

  it("the master router's sensitive write guard is unchanged elsewhere", async () => {
    const res = await post("/hr/aadhaar/initiate", tokenFor(101, D.MANAGER), { aadhaar_number: "999999999999", consent_given: true });
    assert.ok(res.status === 403 || (res.body && res.body.code === 403), res.text);
  });
});
