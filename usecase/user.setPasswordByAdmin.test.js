const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const buildUserUsecase = require("./user");
const F = require("../test_support/auth_fixtures");

/** An administrator setting an employee's password directly. */
const ADMIN = 1;
const EMP = 7;
const HR = 8;
const OTHER_ADMIN = 9;
const SERVICE = 10;
const DISABLED = 11;
const NEXT = "blue-kettle-42";

const build = () => {
  const row = (over) => F.employeeRow({ password: F.legacyHash("old-secret-1"), ...over });
  const rows = {
    admin: row({ user_id: ADMIN, username: "admin", employee_id: 1, user_type: 2 }),
    emp: row({ user_id: EMP, username: "emp", failed_login_count: 5, locked_until: new Date(Date.now() + 60000) }),
    hr: row({ user_id: HR, username: "hr", employee_id: 1004 }),
    admin2: row({ user_id: OTHER_ADMIN, username: "admin2", employee_id: 2, user_type: 2 }),
    tally: row({ user_id: SERVICE, username: "tally", is_service_account: 1 }),
    gone: row({ user_id: DISABLED, username: "gone", status: 0 }),
  };
  const repo = F.fakeUserRepo(rows);
  const authLog = F.fakeAuthLog();
  return { rows, repo, authLog, usecase: buildUserUsecase(repo, {}, {}, { config: F.config(), authLogRepo: authLog }) };
};
const untouched = (repo) => assert.equal(repo.calls.some((c) => c[0] === "setModernPassword"), false);

describe("setPasswordByAdmin", () => {
  it("replaces the password, clears the lock, and the new one signs in while the old does not", async () => {
    const { rows, usecase } = build();
    assert.equal((await usecase.setPasswordByAdmin(EMP, NEXT, ADMIN)).code, 200);
    assert.equal(rows.emp.password_algo, "scrypt");
    assert.equal(rows.emp.password, null);
    assert.equal(rows.emp.locked_until, null);
    assert.ok(rows.emp.token_valid_from, "older sessions are stamped out");

    const verify = require("../services/password").verifyUser;
    assert.equal((await verify(rows.emp, NEXT)).ok, true);
    assert.equal((await verify(rows.emp, "old-secret-1")).ok, false);
  });

  it("makes the employee choose their own by default, and not when told otherwise", async () => {
    const { rows, usecase } = build();
    await usecase.setPasswordByAdmin(EMP, NEXT, ADMIN);
    assert.equal(rows.emp.must_change_password, 1);
    await usecase.setPasswordByAdmin(EMP, NEXT, ADMIN, { mustChange: false });
    assert.equal(rows.emp.must_change_password, 0);
  });

  it("kills an outstanding reset link", async () => {
    const { usecase } = build();
    const { setup_token } = await usecase.issueReset(EMP, ADMIN);
    await usecase.setPasswordByAdmin(EMP, NEXT, ADMIN);
    await assert.rejects(() => usecase.redeemSetupToken(setup_token, "green-lamp-77"), (e) => e.code === "TOKEN_INVALID");
  });

  it("audits who did it to whom, never the password", async () => {
    const { authLog, usecase } = build();
    await usecase.setPasswordByAdmin(EMP, NEXT, ADMIN, { ip: "1.2.3.4" });
    const e = authLog.events.find((x) => x.event === "admin_password_set");
    assert.equal(e.userId, EMP);
    assert.equal(e.actorUserId, ADMIN);
    assert.equal(JSON.stringify(authLog.events).includes(NEXT), false);
  });

  it("applies the password policy", async () => {
    const { repo, usecase } = build();
    for (const bad of ["short", "1003@123", "9000000000", "password", undefined]) {
      await assert.rejects(() => usecase.setPasswordByAdmin(EMP, bad, ADMIN), (e) => e.name === "ValidationError");
    }
    untouched(repo);
  });

  it("a non-admin holding the permission cannot take over an administrator, by either route", async () => {
    const { repo, usecase } = build();
    await assert.rejects(() => usecase.setPasswordByAdmin(OTHER_ADMIN, NEXT, HR), (e) => e.code === "ADMIN_ACCOUNT");
    await assert.rejects(() => usecase.issueReset(OTHER_ADMIN, HR), (e) => e.code === "ADMIN_ACCOUNT");
    untouched(repo);
    assert.equal(repo.tokens.length, 0);
    assert.equal((await usecase.setPasswordByAdmin(EMP, NEXT, HR)).code, 200);
    assert.equal((await usecase.setPasswordByAdmin(OTHER_ADMIN, NEXT, ADMIN)).code, 200);
  });

  it("refuses yourself, integration, disabled and unknown accounts", async () => {
    const { repo, usecase } = build();
    await assert.rejects(() => usecase.setPasswordByAdmin(ADMIN, NEXT, ADMIN), (e) => e.name === "ValidationError");
    await assert.rejects(() => usecase.setPasswordByAdmin(SERVICE, NEXT, ADMIN), (e) => e.code === "SERVICE_ACCOUNT");
    await assert.rejects(() => usecase.setPasswordByAdmin(DISABLED, NEXT, ADMIN), (e) => e.code === "ACCOUNT_DISABLED");
    await assert.rejects(() => usecase.setPasswordByAdmin(404, NEXT, ADMIN), (e) => e.status === 404);
    untouched(repo);
  });
});
