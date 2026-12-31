/** node --test utils/retailpilot_change.test.js */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { detectChange, openChange } = require("./retailpilot_change");
const { sourceOf, buildSource } = require("./retailpilot_merge");

const bill = (over = {}) => ({
  supplier_id: "V1", supplier_name: "A Supplier", supplier_gstn: "34AAAAA0000A1Z5",
  mmh_mrc_dt: "2026-12-20", mmh_mrc_amt: 603649, mmh_dist_bill_dt: "2026-12-17", mmh_dist_bill_no: "PDY51840",
  mmh_manual_disc: 0, mmd_goods_tcs_amt: 0,
  tot_sgst_amt: 37425.5, tot_cgst_amt: 37425.5, tot_igst_amt: 0, tot_gst_cess_amt: 0,
  sgst: [{ PERC: 2.5, TAXABLE: 156428.85, VALUE: 3910.72 }, { PERC: 9, TAXABLE: 372386.45, VALUE: 33514.78 }],
  cgst: [{ PERC: 2.5, TAXABLE: 156428.85, VALUE: 3910.72 }, { PERC: 9, TAXABLE: 372386.45, VALUE: 33514.78 }],
  igst: [], cess: [],
  ...over,
});
/** As stored: `held` in the columns, `sent` as RetailPilot's last values. */
const stored = (held, sent = held) => ({ ...held, retailpilot_source: buildSource(sourceOf(sent), null) });
const FIXED_TAX = {
  tot_sgst_amt: 37424.19, tot_cgst_amt: 37424.19,
  sgst: [{ PERC: 2.5, TAXABLE: 156428.33, VALUE: 3910.71 }, { PERC: 9, TAXABLE: 372371.98, VALUE: 33513.48 }],
  cgst: [{ PERC: 2.5, TAXABLE: 156428.33, VALUE: 3910.71 }, { PERC: 9, TAXABLE: 372371.98, VALUE: 33513.48 }],
};
/** The table row a detection leaves behind. */
const record = (d, status = d.status) => ({
  status, baseline: JSON.stringify(status === "resolved" ? d.current : d.baseline),
  current_values: JSON.stringify(d.current), fingerprint: d.fingerprint,
});

describe("detectChange", () => {
  it("nothing changed: nothing reported", () => {
    assert.equal(detectChange(stored(bill()), bill(), null).status, "none");
  });

  it("MRC 8551: the taxable per rate and the GST, old and new", () => {
    const d = detectChange(stored(bill()), bill(FIXED_TAX), null);
    assert.equal(d.status, "open");
    assert.deepEqual(d.changes, [
      { field: "Taxable 5%", type: "amount", from: 156428.85, to: 156428.33 },
      { field: "Taxable 18%", type: "amount", from: 372386.45, to: 372371.98 },
      { field: "Total GST", type: "amount", from: 74851, to: 74848.38 },
    ]);
  });

  it("differences of up to one rupee are ignored", () => {
    assert.equal(detectChange(stored(bill()), bill({ mmh_mrc_amt: 603650 }), null).status, "none");
    assert.equal(detectChange(stored(bill()), bill({ mmh_mrc_amt: 603650.01 }), null).status, "open");
  });

  it("supplier, GSTIN, bill number and bill date", () => {
    const d = detectChange(stored(bill()), bill({ supplier_id: "V2", supplier_name: "B Supplier", supplier_gstn: "33BBBBB0000B1Z5", mmh_dist_bill_no: "X-1", mmh_dist_bill_dt: "2026-12-18" }), null);
    assert.deepEqual(d.changes.map((c) => [c.field, c.from, c.to]), [
      ["Supplier", "A Supplier (V1)", "B Supplier (V2)"],
      ["Supplier GSTIN", "34AAAAA0000A1Z5", "33BBBBB0000B1Z5"],
      ["Supplier bill no", "PDY51840", "X-1"],
      ["Supplier bill date", "2026-12-17", "2026-12-18"],
    ]);
  });

  it("a renamed vendor and the MRC date are not changes to the bill", () => {
    assert.equal(detectChange(stored(bill()), bill({ supplier_name: "New Name", mmh_mrc_dt: "2026-12-21" }), null).status, "none");
  });

  it("CGST/SGST turned into IGST at the same rate is a change", () => {
    const igst = { tot_sgst_amt: 0, tot_cgst_amt: 0, tot_igst_amt: 74851, sgst: [], cgst: [], igst: [{ PERC: 5, TAXABLE: 156428.85, VALUE: 7821.44 }, { PERC: 18, TAXABLE: 372386.45, VALUE: 67029.56 }] };
    assert.equal(detectChange(stored(bill()), bill(igst), null).changes.length, 4);
  });

  it("Accounts' own correction is not a RetailPilot change, also when another field changes", () => {
    const held = bill({ supplier_gstn: "34ZZZZZ0000Z1Z5" });
    assert.equal(detectChange(stored(held, bill()), bill(), null).status, "none");
    const d = detectChange(stored(held, bill()), bill({ mmh_mrc_amt: 600000 }), null);
    assert.deepEqual(d.changes.map((c) => c.field), ["Bill amount"]);
    // and the next sync, now from the record, says the same
    assert.deepEqual(detectChange(stored(held, bill()), bill({ mmh_mrc_amt: 600000 }), record(d)).changes, d.changes);
  });

  it("RetailPilot now agrees with Accounts' correction: nothing to report", () => {
    const held = bill({ supplier_gstn: "34ZZZZZ0000Z1Z5" });
    assert.equal(detectChange(stored(held, bill()), held, null).status, "none");
  });

  it("resolved stays resolved, a later change reopens it from the accepted values, and undoing that closes it", () => {
    const row = stored(bill());
    const first = detectChange(row, bill({ mmh_mrc_amt: 600000 }), null);
    const done = record(first, "resolved");
    assert.equal(detectChange(row, bill({ mmh_mrc_amt: 600000 }), done).status, "resolved");
    const again = detectChange(row, bill({ mmh_mrc_amt: 590000 }), done);
    assert.deepEqual(again.changes, [{ field: "Bill amount", type: "amount", from: 600000, to: 590000 }]);
    // even back to the original value: Tally now holds 600000
    assert.equal(detectChange(row, bill(), done).status, "open");
  });

  it("an open change RetailPilot takes back is dropped", () => {
    const row = stored(bill());
    const d = detectChange(row, bill({ mmh_mrc_amt: 600000 }), null);
    assert.equal(detectChange(row, bill(), record(d)).status, "none");
  });
});

it("openChange: only an open record is shown", () => {
  const d = detectChange(stored(bill()), bill({ mmh_mrc_amt: 600000 }), null);
  assert.deepEqual(openChange(record(d)).changes, d.changes);
  assert.equal(openChange(record(d, "resolved")), null);
  assert.equal(openChange({ status: null }), null);
});
