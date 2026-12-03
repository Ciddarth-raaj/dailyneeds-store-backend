/**
 * Team Payslips: a reporting manager reads only their DIRECT reports'
 * PUBLISHED payslips, as the stripped manager's copy, and every open is logged.
 *
 *   node --test usecase/team_payslip.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { freezeSnapshot } = require("../utils/payslip_snapshot");
const buildUsecase = require("./team_payslip");

const SNAPSHOT = {
  document_type: "PAYSLIP",
  period: { year: 2026, month: 10, label: "October 2026" },
  employee: { employee_id: 101, employee_name: "Kumar", bank_account_masked: "XXXXXX1234", pan_masked: "XXXXXX234F", pay_type: "BANK" },
  statutory: { uan: "100200300400" },
  earnings: { lines: [], total: "100.00" },
  deductions: { lines: [], total: "0.00" },
  final: { net_pay: "100.00" },
};
const frozen = freezeSnapshot(SNAPSHOT);

// Manager 7 has 101 as a direct report (first level). 202 reports to someone else.
function fakeRepo({ tamper = false, logFails = false } = {}) {
  const calls = { logged: [], reportChecks: [] };
  return {
    calls,
    async listDirectReports({ managerEmployeeId }) {
      calls.listedFor = managerEmployeeId;
      return [
        { employee_id: 101, employee_name: "Kumar", status: 1, designation_name: "Cashier", payslip_id: 55, document_type: "PAYSLIP", published_at: "2026-11-01 10:00:00" },
        { employee_id: 103, employee_name: "Ravi", status: 1, designation_name: "Picker", payslip_id: null },
      ];
    },
    async isDirectReport({ managerEmployeeId, employeeId }) {
      calls.reportChecks.push([managerEmployeeId, employeeId]);
      return managerEmployeeId === 7 && employeeId === 101;
    },
    async getPublishedForMonth({ employeeId, year, month }) {
      if (employeeId !== 101 || year !== 2026 || month !== 10) return null;
      return { payslip_id: 55, snapshot_json: frozen.text, snapshot_sha256: tamper ? "0".repeat(64) : frozen.sha256, published_at: "2026-11-01 10:00:00" };
    },
    async logView(entry) {
      if (logFails) throw new Error("db down");
      calls.logged.push(entry);
    },
  };
}

describe("TeamPayslipUsecase.list", () => {
  it("lists the caller's direct reports with published status and no figure", async () => {
    const repo = fakeRepo();
    const res = await buildUsecase({ teamRepo: repo }).list({ managerEmployeeId: 7, year: 2026, month: 10 });
    assert.equal(repo.calls.listedFor, 7);
    assert.equal(res.label, "October 2026");
    assert.deepEqual(res.employees.map((e) => [e.employee_id, e.published]), [[101, true], [103, false]]);
    assert.ok(!JSON.stringify(res).includes("net_pay"));
  });

  it("a login with no employee has no team", async () => {
    await assert.rejects(
      buildUsecase({ teamRepo: fakeRepo() }).list({ managerEmployeeId: null, year: 2026, month: 10 }),
      { name: "NotFoundError" }
    );
  });

  it("refuses an impossible month", async () => {
    await assert.rejects(
      buildUsecase({ teamRepo: fakeRepo() }).list({ managerEmployeeId: 7, year: 2026, month: 13 }),
      { name: "ValidationError" }
    );
  });
});

describe("TeamPayslipUsecase.detail", () => {
  it("returns the stripped manager's copy of a direct report's published payslip, and logs the view", async () => {
    const repo = fakeRepo();
    const res = await buildUsecase({ teamRepo: repo }).detail({
      managerEmployeeId: 7, employeeId: 101, year: 2026, month: 10, viewerUserId: 70, clientIp: "10.0.0.5",
    });
    assert.equal(res.payslip.employee.employee_name, "Kumar");
    assert.equal(res.payslip.final.net_pay, "100.00");
    const text = JSON.stringify(res);
    ["XXXXXX1234", "XXXXXX234F", "100200300400", "BANK"].forEach((v) => assert.ok(!text.includes(v), `leaked ${v}`));
    assert.deepEqual(repo.calls.logged, [
      { payslipId: 55, employeeId: 101, viewerEmployeeId: 7, viewerUserId: 70, year: 2026, month: 10, clientIp: "10.0.0.5", action: "VIEW" },
    ]);
  });

  it("someone who does not report to the caller is a 404, and nothing is logged", async () => {
    const repo = fakeRepo();
    await assert.rejects(
      buildUsecase({ teamRepo: repo }).detail({ managerEmployeeId: 8, employeeId: 101, year: 2026, month: 10 }),
      { name: "NotFoundError" }
    );
    await assert.rejects(
      buildUsecase({ teamRepo: repo }).detail({ managerEmployeeId: 7, employeeId: 202, year: 2026, month: 10 }),
      { name: "NotFoundError" }
    );
    assert.equal(repo.calls.logged.length, 0);
  });

  it("the caller's own payslip is never served here", async () => {
    const repo = fakeRepo();
    await assert.rejects(
      buildUsecase({ teamRepo: repo }).detail({ managerEmployeeId: 7, employeeId: 7, year: 2026, month: 10 }),
      { name: "NotFoundError" }
    );
    assert.equal(repo.calls.reportChecks.length, 0);
  });

  it("an unpublished month is a 404", async () => {
    await assert.rejects(
      buildUsecase({ teamRepo: fakeRepo() }).detail({ managerEmployeeId: 7, employeeId: 101, year: 2026, month: 9 }),
      { name: "NotFoundError" }
    );
  });

  it("a snapshot that fails its integrity check is refused and not logged", async () => {
    const repo = fakeRepo({ tamper: true });
    await assert.rejects(
      buildUsecase({ teamRepo: repo }).detail({ managerEmployeeId: 7, employeeId: 101, year: 2026, month: 10 }),
      { name: "PayslipSnapshotError" }
    );
    assert.equal(repo.calls.logged.length, 0);
  });

  it("if the view cannot be logged, the payslip is not shown", async () => {
    await assert.rejects(
      buildUsecase({ teamRepo: fakeRepo({ logFails: true }) }).detail({ managerEmployeeId: 7, employeeId: 101, year: 2026, month: 10 }),
      /db down/
    );
  });
});

describe("TeamPayslipUsecase.download", () => {
  // The fake renderer returns the JSON it was asked to print, so the test can
  // see exactly what reached the PDF.
  const renderPdfs = async (copies) => copies.map((c) => Buffer.from(JSON.stringify(c)));
  const pdfText = (file) => Buffer.from(file.pdf_base64, "base64").toString("utf8");

  it("renders the stripped manager's copy for each direct report and logs each as a DOWNLOAD", async () => {
    const repo = fakeRepo();
    const res = await buildUsecase({ teamRepo: repo, renderPdfs }).download({
      managerEmployeeId: 7, employeeIds: [101, 101], year: 2026, month: 10, viewerUserId: 70, clientIp: "10.0.0.5",
    });
    assert.equal(res.files.length, 1, "a repeated id is one file");
    assert.equal(res.files[0].employee_id, 101);
    assert.match(res.files[0].file_name, /^Payslip_Oct-2026_101_Kumar\.pdf$/);
    const printed = pdfText(res.files[0]);
    assert.ok(printed.includes("Kumar"));
    ["XXXXXX1234", "XXXXXX234F", "100200300400", "BANK", "statutory"].forEach((v) =>
      assert.ok(!printed.includes(v), `the PDF must not carry ${v}`)
    );
    assert.deepEqual(repo.calls.logged.map((l) => [l.employeeId, l.action, l.viewerEmployeeId]), [[101, "DOWNLOAD", 7]]);
  });

  it("skips anyone who does not report to the caller, the caller themselves, and unpublished months - none logged", async () => {
    const repo = fakeRepo();
    const res = await buildUsecase({ teamRepo: repo, renderPdfs }).download({
      managerEmployeeId: 7, employeeIds: [101, 202, 7], year: 2026, month: 10,
    });
    assert.deepEqual(res.files.map((f) => f.employee_id), [101]);
    assert.deepEqual(res.skipped, [
      { employee_id: 202, reason: "NOT_AVAILABLE" },
      { employee_id: 7, reason: "NOT_AVAILABLE" },
    ]);
    assert.equal(repo.calls.logged.length, 1);

    const none = await buildUsecase({ teamRepo: fakeRepo(), renderPdfs }).download({
      managerEmployeeId: 7, employeeIds: [101], year: 2026, month: 9,
    });
    assert.deepEqual(none.files, []);
  });

  it("refuses an empty list, a bad id and more than 25", async () => {
    const uc = buildUsecase({ teamRepo: fakeRepo(), renderPdfs });
    await assert.rejects(uc.download({ managerEmployeeId: 7, employeeIds: [], year: 2026, month: 10 }), { name: "ValidationError" });
    await assert.rejects(uc.download({ managerEmployeeId: 7, employeeIds: [0], year: 2026, month: 10 }), { name: "ValidationError" });
    const ids = Array.from({ length: 26 }, (_, i) => i + 1);
    await assert.rejects(uc.download({ managerEmployeeId: 7, employeeIds: ids, year: 2026, month: 10 }), { name: "ValidationError" });
  });

  it("a login with no employee downloads nothing", async () => {
    await assert.rejects(
      buildUsecase({ teamRepo: fakeRepo(), renderPdfs }).download({ managerEmployeeId: null, employeeIds: [101], year: 2026, month: 10 }),
      { name: "NotFoundError" }
    );
  });
});
