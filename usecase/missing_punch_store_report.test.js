/**
 *   node --test usecase/missing_punch_store_report.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const factory = require("./missing_punch_store_report");

const DN1 = "-1003970842072";
const DN2 = "-1004474545191";

const row = (employee_id, store_id, outlet_name, extra = {}) => ({
  employee_id,
  employee_name: `Emp <${employee_id}>`,
  store_id,
  outlet_name,
  punch_times: ["09:02"],
  ...extra,
});

function setup({ rows, outlets = [], groups = [], send }) {
  const sent = [];
  let browsers = 0;
  const uc = factory({
    attendanceMissingUsecase: {
      getTelegramCandidates: async () => ({ meta: { effective_to_date: "2026-12-30" }, data: rows }),
    },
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
    const r = await uc.run();
    assert.equal(r.code, 200);
    assert.equal(r.row_count, 3);
    assert.deepEqual(sent.map((s) => s.chat), [DN2, DN1]);
    assert.match(sent[0].html, /Emp &lt;1&gt;/);
    assert.match(sent[0].html, /Emp &lt;3&gt;/);
    assert.match(sent[0].html, /Waiting for approval/);
    assert.doesNotMatch(sent[0].html, /Emp &lt;2&gt;/);
    assert.doesNotMatch(sent[1].html, /Emp &lt;[13]&gt;/);
    assert.equal(sent[0].caption, "Missing punch - 30 Dec 2026\nECR\n2 employees");
  });

  it("every team group is reached by its own store's code, the Warehouse by its id", async () => {
    const codes = [[4, "DN1"], [3, "DN2"], [5, " dn3 "], [6, "DN4"], [7, "DN5"], [2, "DNHO"]];
    const { uc, sent } = setup({
      rows: codes.map(([id, code]) => row(id * 10, id, code)),
      outlets: codes.map(([outlet_id, outlet_code]) => ({ outlet_id, outlet_code })),
    });
    assert.equal((await uc.run()).code, 200);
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
    await uc.run();
    assert.deepEqual(sent.map((s) => s.chat), ["-3"]);
  });

  it("one store failing, or having no group, is reported and does not stop the rest", async () => {
    const { uc, sent } = setup({
      rows: [row(1, 3, "ECR"), row(2, 4, "Lawspet"), row(3, 5, "Moolakulam"), row(4, null, null)],
      outlets: [{ outlet_id: 3, outlet_code: "DN2" }, { outlet_id: 4, outlet_code: "DN1" }],
      send: async (chat) => { if (chat === DN2) throw new Error("chat not found"); },
    });
    const r = await uc.run();
    assert.deepEqual(sent.map((s) => s.chat), [DN1]);
    assert.equal(r.code, 502);
    assert.match(r.msg, /ECR: chat not found/);
    assert.match(r.msg, /Moolakulam: no Telegram group/);
    assert.match(r.msg, /No store: no Telegram group/);
  });

  it("nothing missing: nothing sent and no browser started", async () => {
    const { uc, sent, browsers } = setup({ rows: [] });
    assert.equal((await uc.run()).code, 200);
    assert.equal(sent.length, 0);
    assert.equal(browsers(), 0);
  });
});
