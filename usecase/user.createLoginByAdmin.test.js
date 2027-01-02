const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const buildUserUsecase = require("./user");
const F = require("../test_support/auth_fixtures");

/** A joiner has an employee record and no login; an administrator creates it. */
const build = (employee = { employee_id: 2050, status: 1, primary_contact_number: "9000000001" }, created = 77) => {
  const inserts = [];
  const authLog = F.fakeAuthLog();
  const repo = {
    getEmployeeForLogin: async () => employee,
    createEmployeeLogin: async (...args) => (inserts.push(args), created),
    listEmployeesWithoutLogin: async () => [{ employee_id: 2050, employee_name: "Joiner" }],
    listManageableAccounts: async () => [{ user_id: 7, username: "1003", employee_name: "Old" }],
  };
  return { inserts, authLog, usecase: buildUserUsecase(repo, {}, {}, { config: F.config(), authLogRepo: authLog }) };
};

describe("createLoginByAdmin", () => {
  it("creates it with the employee code as username and a working password", async () => {
    const { inserts, authLog, usecase } = build();
    const r = await usecase.createLoginByAdmin(2050, "blue-kettle-42", 1);
    assert.deepEqual([r.code, r.user_id, r.username], [200, 77, "2050"]);
    const [username, employeeId, hash, opts] = inserts[0];
    assert.deepEqual([username, employeeId, opts.mustChange], ["2050", 2050, true]);
    const row = F.employeeRow({ password_algo: "scrypt", password_hash: hash });
    assert.equal((await require("../services/password").verifyUser(row, "blue-kettle-42")).ok, true);
    assert.ok(authLog.has("admin_login_created"));
    assert.equal(JSON.stringify(authLog.events).includes("blue-kettle-42"), false);
  });

  it("refuses a predictable password, an inactive or unknown employee", async () => {
    const { inserts, usecase } = build();
    for (const bad of ["2050@123", "9000000001", "short"]) {
      await assert.rejects(() => usecase.createLoginByAdmin(2050, bad, 1), (e) => e.name === "ValidationError");
    }
    assert.equal(inserts.length, 0);
    await assert.rejects(() => build({ employee_id: 1, status: 0 }).usecase.createLoginByAdmin(1, "blue-kettle-42", 1), (e) => e.status === 403);
    await assert.rejects(() => build(null).usecase.createLoginByAdmin(1, "blue-kettle-42", 1), (e) => e.status === 404);
  });

  it("says so when the employee already has a login", async () => {
    await assert.rejects(() => build(undefined, null).usecase.createLoginByAdmin(2050, "blue-kettle-42", 1), /already has a login/);
  });

  it("lists employees without a login ahead of the logins", async () => {
    const rows = await build().usecase.listManageableAccounts();
    assert.deepEqual(rows.map((r) => r.user_id), [null, 7]);
  });
});
