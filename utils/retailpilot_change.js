const crypto = require("crypto");
const { sourceOf, parseSource } = require("./retailpilot_merge");

/**
 * What changed in RetailPilot after a bill was approved or pushed to Tally.
 *
 * The sync never writes such a bill, so the change is reported to Accounts:
 * the value DNDS (and Tally) hold, and RetailPilot's value now.
 *
 * Only what RetailPilot itself changed counts: a field that differs because
 * Accounts corrected it, while RetailPilot still sends what it always did,
 * is not reported.
 *
 * Not compared: the MRC date (the day the bill was entered - it cannot be
 * edited in RetailPilot, and bills imported before that rule hold another
 * date) and the supplier's name on its own (renaming a vendor would flag
 * every bill it ever sent); the name is shown when the supplier id changes.
 */

/** Amount differences up to this many rupees are not reported. */
const TOLERANCE = 1;

const paise = (v) => Math.round((Number(v) || 0) * 100);
const rupees = (p) => p / 100;

/** The compared values, from sourceOf()'s form of a bill. */
function comparable(fields) {
  let tax = {};
  try {
    tax = JSON.parse(fields.tax) || {};
  } catch (e) {
    tax = {};
  }
  const taxable = {};
  const add = (lines, factor, suffix) => {
    for (const [perc, amount] of lines || []) {
      const label = `Taxable ${Number((perc * factor).toFixed(2))}%${suffix}`;
      taxable[label] = rupees(paise(taxable[label]) + paise(amount));
    }
  };
  add(tax.sgst, 2, "");
  add(tax.igst, 1, " (IGST)");
  const [sgst, cgst, igst, cess] = tax.t || [];
  return {
    supplier_id: fields.supplier_id,
    supplier_name: fields.supplier_name,
    supplier_gstn: String(fields.supplier_gstn || "").toUpperCase(),
    mmh_dist_bill_no: fields.mmh_dist_bill_no,
    mmh_dist_bill_dt: fields.mmh_dist_bill_dt,
    mmh_mrc_amt: fields.mmh_mrc_amt,
    mmd_goods_tcs_amt: fields.mmd_goods_tcs_amt,
    tax: {
      taxable,
      gst: rupees(paise(sgst) + paise(cgst) + paise(igst)),
      cess: rupees(paise(cess)),
    },
  };
}

const amountChanged = (a, b) => Math.abs(paise(a) - paise(b)) > TOLERANCE * 100;
const textChanged = (a, b) => (a == null ? "" : String(a)) !== (b == null ? "" : String(b));

const taxLabels = (a, b) => [...new Set([...Object.keys(a.taxable), ...Object.keys(b.taxable)])];

function taxChanged(a, b) {
  return (
    taxLabels(a, b).some((l) => amountChanged(a.taxable[l], b.taxable[l])) ||
    amountChanged(a.gst, b.gst) ||
    amountChanged(a.cess, b.cess)
  );
}

/** Compared units; tax is one, as in the merge. */
const CHANGED = {
  status: textChanged, // debit notes only
  supplier_id: textChanged,
  supplier_gstn: textChanged,
  mmh_dist_bill_no: textChanged,
  mmh_dist_bill_dt: textChanged,
  mmh_mrc_amt: amountChanged,
  mmd_goods_tcs_amt: amountChanged,
  tot_item_value: amountChanged, // debit notes only
  tax: taxChanged,
};

const LABELS = {
  status: "Status",
  tot_item_value: "Debit note value",
  supplier_gstn: "Supplier GSTIN",
  mmh_dist_bill_no: "Supplier bill no",
  mmh_dist_bill_dt: "Supplier bill date",
  mmh_mrc_amt: "Bill amount",
  mmd_goods_tcs_amt: "TCS",
};

/** [{ field, type: "text"|"date"|"amount", from, to }], empty when equal. */
function describeChanges(from, to) {
  const out = [];
  for (const [key, changed] of Object.entries(CHANGED)) {
    if (!changed(from[key], to[key])) continue;
    if (key === "supplier_id") {
      out.push({
        field: "Supplier",
        type: "text",
        from: `${from.supplier_name || "-"} (${from.supplier_id || "-"})`,
        to: `${to.supplier_name || "-"} (${to.supplier_id || "-"})`,
      });
    } else if (key === "tax") {
      const amounts = [
        ...taxLabels(from.tax, to.tax).map((l) => [l, from.tax.taxable[l], to.tax.taxable[l]]),
        ["Total GST", from.tax.gst, to.tax.gst],
        ["Cess", from.tax.cess, to.tax.cess],
      ];
      // Every tax figure that moved at all, so the voucher can be corrected
      // in full once one of them moved enough to report the bill.
      for (const [field, a, b] of amounts) {
        if (paise(a) !== paise(b)) out.push({ field, type: "amount", from: Number(a) || 0, to: Number(b) || 0 });
      }
    } else {
      const type = key === "mmh_dist_bill_dt" ? "date" : changed === amountChanged ? "amount" : "text";
      out.push({ field: LABELS[key], type, from: from[key], to: to[key] });
    }
  }
  return out;
}

const fingerprintOf = (values) =>
  crypto.createHash("sha1").update(JSON.stringify(values)).digest("hex");

const parse = (text) => {
  try {
    return typeof text === "string" ? JSON.parse(text) : text || null;
  } catch (e) {
    return null;
  }
};

/**
 * @param existing the stored purchase row (with retailpilot_source)
 * @param incoming RetailPilot's values now (lowercase columns)
 * @param record   the purchase_retailpilot_change row, or null
 * @returns {{ status: "none"|"open"|"resolved", baseline, current, fingerprint, changes }}
 *   none: nothing to report and nothing to keep
 */
function detectChange(existing, incoming, record) {
  const current = comparable(sourceOf(incoming));

  let baseline = record && parse(record.baseline);
  if (!baseline) {
    // First look: from what DNDS holds, but only where RetailPilot moved
    // since the values it last sent.
    const held = comparable(sourceOf(existing));
    const source = parseSource(existing.retailpilot_source);
    const sent = source ? comparable(source.fields) : null;
    baseline = { ...current };
    for (const [key, changed] of Object.entries(CHANGED)) {
      const moved = !sent || changed(sent[key], current[key]);
      if (!moved || !changed(held[key], current[key])) continue;
      baseline[key] = held[key];
      if (key === "supplier_id") baseline.supplier_name = held.supplier_name;
    }
  }

  return conclude(baseline, current, record);
}

/** The outcome of comparing RetailPilot's values with the baseline. */
function conclude(baseline, current, record) {
  const fingerprint = fingerprintOf(current);
  const changes = describeChanges(baseline, current);
  if (changes.length) return { status: "open", baseline, current, fingerprint, changes };
  // RetailPilot is back to what Accounts accepted: keep that as the baseline.
  if (record && record.status === "resolved") {
    return { status: "resolved", baseline, current: baseline, fingerprint: record.fingerprint, changes };
  }
  return { status: "none", baseline, current, fingerprint, changes };
}

const ACTIVE = "Active";

/** A debit note's compared values: supplier, value and tax. */
function debitNoteValues(row, status) {
  const all = comparable(sourceOf(row));
  return {
    status,
    supplier_id: all.supplier_id,
    supplier_name: all.supplier_name,
    supplier_gstn: all.supplier_gstn,
    tot_item_value: rupees(paise(row.tot_item_value)),
    tax: all.tax,
  };
}

/**
 * The same for a debit note the sync does not write (approved, in Tally,
 * saved by Accounts) or that RetailPilot no longer has as submitted.
 *
 * @param existing the stored debit_note row
 * @param incoming { row, ts } RetailPilot's values now (lowercase columns)
 *   with their content hash, or { status } when it was cancelled there: only
 *   the status is then a change
 * @param record   the debit_note_retailpilot_change row, or null
 */
function detectDebitNoteChange(existing, incoming, record) {
  const known = record && parse(record.baseline);
  const held = known || debitNoteValues(existing, ACTIVE);
  if (incoming.status) return conclude(held, { ...held, status: incoming.status }, record);

  const current = debitNoteValues(incoming.row, ACTIVE);
  // RetailPilot has no GSTIN for some stock returns; Accounts' stays.
  if (!current.supplier_gstn) current.supplier_gstn = held.supplier_gstn;
  // Same content as last synced: what differs is Accounts' own correction.
  if (!known && String(existing.ts) === String(incoming.ts)) return conclude(current, current, record);
  return conclude(held, current, record);
}

/** The open change of a purchase or debit note for the screen, or null. */
function openChange({ status, baseline, current_values, fingerprint, detected_at }) {
  if (status !== "open") return null;
  const from = parse(baseline);
  const to = parse(current_values);
  if (!from || !to) return null;
  return { fingerprint, detected_at, changes: describeChanges(from, to) };
}

/** RetailPilot's values to keep for checkAgainst(). */
const purchaseValues = (row) => comparable(sourceOf(row));

const sameText = (a, b) => String(a || "").trim().toUpperCase() === String(b || "").trim().toUpperCase();

/**
 * A bill as it is shown now against RetailPilot's values of the last sync.
 * The supplier id is left out: a bill read back from Tally can carry another
 * id for the same supplier, and a real change of supplier is an open change.
 *
 * @param held   purchaseValues() / debitNoteValues() of the bill
 * @param stored { rk_values, rk_checked_at } from retailpilot_check
 * @returns {{ checked_at, differences }} or null when never checked
 */
function checkAgainst(held, { rk_values, rk_checked_at }) {
  const latest = parse(rk_values);
  if (!latest) return null;
  const current = { ...latest, supplier_id: held.supplier_id, supplier_name: held.supplier_name };
  if (!current.supplier_gstn) current.supplier_gstn = held.supplier_gstn;
  if (sameText(current.mmh_dist_bill_no, held.mmh_dist_bill_no)) current.mmh_dist_bill_no = held.mmh_dist_bill_no;
  return { checked_at: rk_checked_at, differences: describeChanges(held, current) };
}

module.exports = {
  ACTIVE,
  TOLERANCE,
  comparable,
  describeChanges,
  detectChange,
  detectDebitNoteChange,
  openChange,
  purchaseValues,
  debitNoteValues,
  checkAgainst,
};
