const fs = require("fs");
const path = require("path");
const { company } = require("../constants/payment_advice");
const {
  escapeHtml: h,
  inr,
  rupeesInWords,
  paymentReference,
  prettyDate,
} = require("../utils/payment_advice");

/**
 * The supplier Payment Advice PDF: HTML here, rendered by services/pdf
 * (withBrowser, the time-bounded Chrome every PDF in this server uses).
 *
 * Same layout as the advice the Tally-side script produced: logo + company
 * block, title row, Paid To / Payment Details, Amount Paid band, bills table,
 * Payment Queries panel, footer. Brand purple #742F8F, accent orange.
 */

const LOGO_PATH = path.join(__dirname, "..", "assets", "payment_advice", "logo.png");
let logoDataUri = null;
function logo() {
  if (logoDataUri === null) {
    try {
      logoDataUri = `data:image/png;base64,${fs.readFileSync(LOGO_PATH).toString("base64")}`;
    } catch (_) {
      logoDataUri = "";
    }
  }
  return logoDataUri;
}

const A4 = {
  format: "A4",
  printBackground: true,
  preferCSSPageSize: true,
  margin: { top: "0mm", bottom: "0mm", left: "0mm", right: "0mm" },
};

function parseJson(v, fallback) {
  if (v === null || v === undefined || v === "") return fallback;
  if (typeof v === "object") return v;
  try {
    return JSON.parse(v);
  } catch (_) {
    return fallback;
  }
}

/** The advice as HTML. `advice` is a payment_advice row. */
function adviceHtml(advice, env = process.env) {
  const co = company(env);
  const bills = parseJson(advice.bills_json, []);
  const party = parseJson(advice.party_json, {});
  const rows = (bills.length ? bills : [{ ref: "On Account", type: "", amount: advice.amount }])
    .map(
      (b, i) => `<tr class="${i % 2 ? "alt" : ""}">
        <td>${i + 1}</td><td>${h(b.ref || "-")}</td><td>${h(b.type || "-")}</td>
        <td class="num">${inr(b.amount)}</td></tr>`
    )
    .join("");
  const address = (party.address || []).slice(0, 4).map((a) => `<div class="muted">${h(a)}</div>`).join("");
  const gstin = party.gstin ? `<div class="muted">GSTIN: ${h(party.gstin)}</div>` : "";
  const narration = advice.narration
    ? `<div class="narration"><b>Narration:</b> ${h(advice.narration)}</div>`
    : "";
  const detail = [
    ["Payment date", prettyDate(advice.voucher_date)],
    ["Bank date", prettyDate(advice.bank_date)],
    ["Mode", advice.payment_mode || "-"],
    ["Paid from", advice.bank_ledger || "-"],
    party.account_no && ["Credited to A/c", [party.account_no, party.bank_name].filter(Boolean).join(" - ")],
    party.ifsc && ["IFSC", party.ifsc],
    ["Reference / UTR", paymentReference(advice)],
    ["Voucher no.", advice.voucher_no || "-"],
  ]
    .filter(Boolean)
    .map(([k, v]) => `<tr><td class="k">${h(k)}</td><td class="v">${h(v)}</td></tr>`)
    .join("");

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 0; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Helvetica, Arial, sans-serif; color: #202124; font-size: 12px; }
  .band { height: 6mm; background: #742F8F; }
  .page { padding: 8mm 16mm 0 16mm; min-height: 270mm; position: relative; }
  .head { display: flex; justify-content: space-between; align-items: center; }
  .head img { height: 17mm; max-width: 62mm; object-fit: contain; }
  .co { text-align: right; }
  .co .name { font-weight: bold; font-size: 15px; }
  .muted { color: #5F6368; font-size: 10.5px; line-height: 1.45; }
  .accent { height: 0.9mm; background: #F58220; margin: 5mm 0 4mm; }
  .title { display: flex; justify-content: space-between; align-items: flex-start; }
  .title h1 { margin: 0; color: #742F8F; font-size: 22px; letter-spacing: .3px; }
  .title .meta { text-align: right; color: #5F6368; font-size: 11px; line-height: 1.5; }
  .two { display: flex; gap: 6mm; margin-top: 8mm; }
  .two > div { flex: 1; }
  .label { color: #5F6368; font-size: 9.5px; letter-spacing: .4px; text-transform: uppercase; }
  .party { font-weight: bold; font-size: 14px; margin: 1mm 0; }
  .details { background: rgba(116,47,143,.08); padding: 3mm 4mm; }
  .details table { border-collapse: collapse; width: 100%; margin-top: 1.5mm; }
  .details td { padding: 1mm 0; vertical-align: top; }
  .details .k { color: #5F6368; font-size: 10px; width: 30mm; }
  .details .v { font-weight: bold; }
  .amount { background: #742F8F; color: #fff; padding: 4mm 5mm; margin-top: 7mm;
            display: flex; justify-content: space-between; align-items: center; }
  .amount .big { font-size: 20px; font-weight: bold; }
  .amount .words { font-size: 10.5px; margin-top: 1.5mm; }
  .bills { margin-top: 7mm; }
  .bills table { width: 100%; border-collapse: collapse; margin-top: 2mm; }
  .bills th { background: #742F8F; color: #fff; text-align: left; font-size: 10.5px; padding: 2.4mm 3mm; }
  .bills td { padding: 2.4mm 3mm; border-bottom: .4px solid #D5D9DD; }
  .bills tr.alt td { background: #F7F8F9; }
  .bills .num { text-align: right; }
  .bills tr.total td { font-weight: bold; background: rgba(116,47,143,.08); border-top: 1px solid #742F8F; border-bottom: 0; }
  .narration { color: #5F6368; font-size: 10.5px; margin-top: 4mm; }
  .queries { margin-top: 9mm; background: #F7F8F9; border-left: 2.5px solid #F58220; padding: 3mm 4.5mm; line-height: 1.5; }
  .queries .label { color: #742F8F; font-weight: bold; }
  .foot { position: absolute; left: 16mm; right: 16mm; bottom: 0; border-top: .8px solid #D5D9DD;
          padding-top: 3mm; display: flex; justify-content: space-between; color: #5F6368; font-size: 9.5px; }
  .bottom { position: fixed; bottom: 0; left: 0; right: 0; height: 4mm; background: #742F8F; }
  </style></head><body>
  <div class="band"></div>
  <div class="page">
    <div class="head">
      ${logo() ? `<img src="${logo()}" alt="">` : "<div></div>"}
      <div class="co">
        <div class="name">${h(co.name)}</div>
        <div class="muted">${h(co.address)}</div>
        <div class="muted">${[co.gstin && `GSTIN: ${h(co.gstin)}`, h(co.email)].filter(Boolean).join(" &nbsp;|&nbsp; ")}</div>
      </div>
    </div>
    <div class="accent"></div>
    <div class="title">
      <h1>PAYMENT ADVICE</h1>
      <div class="meta">Advice No. &nbsp;PA-${h(advice.voucher_no || advice.payment_advice_id)}<br>Date &nbsp;${h(prettyDate(advice.voucher_date))}</div>
    </div>
    <div class="two">
      <div>
        <div class="label">Paid to</div>
        <div class="party">${h(advice.ledger_name)}</div>
        ${address}${gstin}
      </div>
      <div class="details">
        <div class="label">Payment details</div>
        <table>${detail}</table>
      </div>
    </div>
    <div class="amount">
      <div><div class="label" style="color:#fff">Amount paid</div><div class="words">${h(rupeesInWords(advice.amount))}</div></div>
      <div class="big">Rs. ${inr(advice.amount)}</div>
    </div>
    <div class="bills">
      <div class="label">Bills settled by this payment</div>
      <table>
        <tr><th style="width:10mm">#</th><th>Bill reference</th><th style="width:30mm">Type</th><th class="num" style="width:40mm">Amount (Rs.)</th></tr>
        ${rows}
        <tr class="total"><td></td><td>Total</td><td></td><td class="num">${inr(advice.amount)}</td></tr>
      </table>
    </div>
    ${narration}
    <div class="queries">
      <div class="label">Payment queries</div>
      <div>Kindly reconcile this payment with your records. In case of any discrepancy, please reach our Accounts Team within 7 days of receipt.</div>
      <div><b>Phone:</b> ${h(co.accountsPhone)} &nbsp; | &nbsp; <b>Email:</b> ${h(co.email)}</div>
    </div>
    <div class="foot" style="bottom:8mm">
      <div>This is a computer-generated advice and does not require a signature.</div>
      <div>Accounts: ${h(co.accountsPhone)} &nbsp;|&nbsp; ${h(co.email)}</div>
    </div>
  </div>
  <div class="bottom"></div>
  </body></html>`;
}

/** Render one advice to a PDF Buffer. `pdf` is services/pdf (withBrowser). */
async function renderAdvicePdf(pdf, advice, env = process.env) {
  const html = adviceHtml(advice, env);
  return pdf.withBrowser((session) => session.renderPdf(html, A4));
}

module.exports = { adviceHtml, renderAdvicePdf, A4 };
