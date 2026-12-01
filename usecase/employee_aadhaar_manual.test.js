process.env.AADHAAR_ENCRYPTION_KEY = "0".repeat(63) + "1"; // 32 bytes, test only
process.env.AADHAAR_FINGERPRINT_KEY = "test-fingerprint-key-at-least-32-chars-long";

const test = require("node:test");
const assert = require("node:assert");
const createUsecase = require("./employee_aadhaar");
const createRoutes = require("../routes/employee_aadhaar_verification");
const P = require("../constants/hr_permissions");

const AADHAAR = "234567890124";
const fakeRepo = (existing = null) => {
  const created = [];
  return {
    created,
    async createVerification(row) {
      created.push(row);
      return 55;
    },
    async findByFingerprint() {
      return existing;
    },
  };
};
const copy = { employee_aadhaar_copy_id: 9, aadhaar_last4: "0124" };
const good = {
  aadhaar_number: AADHAAR,
  consent_given: true,
  original_checked: true,
  demographics: { name: "Test Person", date_of_birth: "1990-01-01", gender: "F", address: "1 Main Road", employee_id: 1 },
};

test("HR's manual approval makes a VERIFIED session, marked manual_hr, bound to the employee, with who approved", async () => {
  const repo = fakeRepo();
  const out = await createUsecase(repo, null).approveManually(good, { actorEmployeeId: 3, targetEmployeeId: 412, copy });
  assert.deepStrictEqual(out, { verification_id: 55, aadhaar_last4: "0124" });
  const row = repo.created[0];
  assert.strictEqual(row.status, "verified");
  assert.strictEqual(row.provider, "manual_hr");
  assert.strictEqual(row.target_employee_id, 412);
  assert.strictEqual(row.consent_actor_employee_id, 3);
  assert.match(row.provider_reference, /approved by employee 3/);
  assert.deepStrictEqual(Object.keys(JSON.parse(row.demographics_json)).sort(), ["address", "date_of_birth", "gender", "name"]);
  assert.ok(!JSON.stringify(row).includes(AADHAAR), "never the number in the clear");
});

test("refused without the copy, with a different copy, without the original checked, or without consent", async () => {
  const uc = createUsecase(fakeRepo(), null);
  await assert.rejects(() => uc.approveManually(good, { targetEmployeeId: 1, copy: null }), /Upload the Aadhaar copy first/);
  await assert.rejects(() => uc.approveManually(good, { targetEmployeeId: 1, copy: { aadhaar_last4: "9999" } }), /ends 9999.*ends 0124/);
  await assert.rejects(() => uc.approveManually({ ...good, original_checked: false }, { targetEmployeeId: 1, copy }), /original Aadhaar was checked/);
  await assert.rejects(() => uc.approveManually({ ...good, consent_given: false }, { targetEmployeeId: 1, copy }), /consent/);
});

test("an Aadhaar that already belongs to someone else cannot be approved for this employee", async () => {
  const uc = createUsecase(fakeRepo({ employee_id: 77, employee_status: 1 }), null);
  await assert.rejects(() => uc.approveManually(good, { targetEmployeeId: 1, copy }), /already belongs to employee 77/);
});

test("the route needs approve_aadhaar_manually, the branch scope and a PENDING Aadhaar", () => {
  const permissions = { require: (...keys) => Object.assign((q, r, n) => n(), { keys }) };
  const branchScope = { requireEmployeeInScope: () => Object.assign((q, r, n) => n(), { scope: true }) };
  const routes = createRoutes({}, {}, permissions, null, branchScope, async () => null);
  const layer = routes.getRouter().stack.find((l) => l.route && l.route.path === "/employee/:employee_id/aadhaar/manual-approve");
  assert.ok(layer, "the route exists");
  const handles = layer.route.stack.map((s) => s.handle);
  assert.deepStrictEqual(handles[0].keys, [P.APPROVE_AADHAAR_MANUALLY]);
  assert.ok(handles[1].scope, "branch scoped");
  assert.strictEqual(handles.length, 4, "keys, scope, PENDING check, handler");
});
