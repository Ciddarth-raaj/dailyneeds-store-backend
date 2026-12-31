/**
 *   node --test usecase/missing_punch_store_report.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const factory = require("./missing_punch_store_report");

const DN1 = "-1003970842072";
const DN2 = "-1004474545191";

const row = (employee_id, store_id, outlet_name, extra = {}) => ({
  attendance_date: "2026-12-30",
  employee_id,
  employee_name: `Emp <${employee_id}>`,
  store_id,
  outlet_name,
  punch_times: ["09:02"],
  ...extra,
});

function setup({ rows, locked = [], asked = [], outlets = [], groups = [], send }) {
  const sent = [];
  let browsers = 0;
  const uc = factory({
    attendanceMissingUsecase: {
      MAX_RANGE_DAYS: 92,
      findMissingAttendance: async (f) => { asked.push([f.from_date, f.to_date, f.today]); return { data: rows }; },
    },
    findPayrollLockedPeriods: async () => locked,
    outletRepo: { get: async () => outlets },
    registryRepo: {
      getAll: async (filter) => {
        assert.deepEqual(filter, { is_active: true });
        return groups;
      },
    },
    pdf: { withBrowser: async (fn) => { browsers += 1; return fn({ renderPdf: async (html) => Buffer.from(html) }); } },
    telegram: {
      sendDocumentBuffer: async (chat, buffer, filename, caption) => {
        if (send) await send(chat);
        sent.push({ chat, html: buffer.toString(), filename, caption });
      },
    },
  });
  return { uc, sent, browsers: () => browsers };
}

describe("missing punch PDF per store", () => {
  it("each store's group gets only its own employees", async () => {
    const { uc, sent } = setup({
      rows: [row(1, 3, "ECR"), row(2, 4, "Lawspet"), row(3, 3, "ECR", { correction_request_pending: true })],
      outlets: [{ outlet_id: 3, outlet_code: "DN2" }, { outlet_id: 4, outlet_code: "DN1" }],
    });
    const r = await uc.run({ today: "2026-12-31" });
    assert.equal(r.code, 200);
    assert.equal(r.row_count, 3);
    assert.deepEqual(sent.map((s) => s.chat), [DN2, DN1]);
    assert.match(sent[0].html, /Emp &lt;1&gt;/);
    assert.match(sent[0].html, /Emp &lt;3&gt;/);
    assert.match(sent[0].html, /Waiting for approval/);
    assert.doesNotMatch(sent[0].html, /Emp &lt;2&gt;/);
    assert.doesNotMatch(sent[1].html, /Emp &lt;[13]&gt;/);
    assert.equal(sent[0].caption, "Missing punches not corrected, up to 30 Dec 2026\nECR\n2 missing punches, 2 employees");
  });

  it("asks from 1 December to yesterday, in parts no wider than the report allows", async () => {
    const asked = [];
    const { uc } = setup({ rows: [], asked });
    await uc.run({ today: "2026-12-31" });
    await uc.run({ today: "2027-04-01" });
    assert.deepEqual(asked, [
      ["2026-12-01", "2026-12-30", "2026-12-31"],
      ["2026-12-01", "2027-03-02", "2027-04-01"],
      ["2027-03-03", "2027-03-31", "2027-04-01"],
    ]);
  });

  it("one employee can have several dates; a payroll-locked month is left out", async () => {
    const { uc, sent } = setup({
      rows: [
        row(1, 3, "ECR", { attendance_date: "2026-12-04" }),
        row(2, 3, "ECR", { attendance_date: "2026-12-05" }),
        row(1, 3, "ECR", { attendance_date: "2027-01-02" }),
        row(1, 3, "ECR", { attendance_date: "2027-01-03" }),
      ],
      locked: [{ employee_id: 1, year: 2026, month: 12 }],
      outlets: [{ outlet_id: 3, outlet_code: "DN2" }],
    });
    await uc.run({ today: "2027-01-05" });
    assert.doesNotMatch(sent[0].html, /04 Dec 2026/);
    for (const d of ["05 Dec 2026", "02 Jan 2027", "03 Jan 2027"]) assert.ok(sent[0].html.includes(d), d);
    assert.match(sent[0].caption, /3 missing punches, 2 employees/);
  });

  it("every team group is reached by its own store's code, the Warehouse by its id", async () => {
    const codes = [[4, "DN1"], [3, "DN2"], [5, " dn3 "], [6, "DN4"], [7, "DN5"], [2, "DNHO"]];
    const { uc, sent } = setup({
      rows: codes.map(([id, code]) => row(id * 10, id, code)),
      outlets: codes.map(([outlet_id, outlet_code]) => ({ outlet_id, outlet_code })),
    });
    assert.equal((await uc.run({ today: "2026-12-31" })).code, 200);
    assert.deepEqual(sent.map((s) => s.chat), [
      DN1, DN2, "-1004360741537", "-1003930801343", "-1004330327070", "-1004422582530",
    ]);
  });

  it("a registered Missing punch group wins; one with no outlet, or for something else, is ignored", async () => {
    const { uc, sent } = setup({
      rows: [row(1, 3, "ECR")],
      outlets: [{ outlet_id: 3, outlet_code: "DN2" }],
      groups: [
        { outlet_id: null, chat_id: "-1", used_for: "Missing punch" },
        { outlet_id: 3, chat_id: "-2", used_for: "Maintenance" },
        { outlet_id: 3, chat_id: "-3", used_for: "Daily missing-punch alerts" },
        { outlet_id: 3, chat_id: "-4", used_for: "Missing punch (old)" },
      ],
    });
    await uc.run({ today: "2026-12-31" });
    assert.deepEqual(sent.map((s) => s.chat), ["-3"]);
  });

  it("one store failing, or having no group, is reported and does not stop the rest", async () => {
    const { uc, sent } = setup({
      rows: [row(1, 3, "ECR"), row(2, 4, "Lawspet"), row(3, 5, "Moolakulam"), row(4, null, null)],
      outlets: [{ outlet_id: 3, outlet_code: "DN2" }, { outlet_id: 4, outlet_code: "DN1" }],
      send: async (chat) => { if (chat === DN2) throw new Error("chat not found"); },
    });
    const r = await uc.run({ today: "2026-12-31" });
    assert.deepEqual(sent.map((s) => s.chat), [DN1]);
    assert.equal(r.code, 502);
    assert.match(r.msg, /ECR: chat not found/);
    assert.match(r.msg, /Moolakulam: no Telegram group/);
    assert.match(r.msg, /No store: no Telegram group/);
  });

  it("a second run while one is sending is refused; a later one is not", async () => {
    let release;
    const { uc, sent } = setup({
      rows: [row(1, 3, "ECR")],
      outlets: [{ outlet_id: 3, outlet_code: "DN2" }],
      send: () => new Promise((r) => { release = r; }),
    });
    const first = uc.run({ today: "2026-12-31" });
    assert.equal((await uc.run({ today: "2026-12-31" })).code, 409);
    while (!release) await new Promise((r) => setImmediate(r));
    release();
    assert.equal((await first).code, 200);
    assert.equal(sent.length, 1);
    assert.equal(uc.running, false);
  });

  it("nothing missing: nothing sent and no browser started", async () => {
    const { uc, sent, browsers } = setup({ rows: [] });
    assert.equal((await uc.run({ today: "2026-12-31" })).code, 200);
    assert.equal(sent.length, 0);
    assert.equal(browsers(), 0);
  });
});
