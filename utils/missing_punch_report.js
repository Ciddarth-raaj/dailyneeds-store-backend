/**
 * The 9:30 am missing punch PDF for ONE store's Telegram group.
 *
 * PURE: rows from `usecase/attendance_missing.js` in, HTML / text out. Which
 * employee is missing a punch is decided there and nowhere else. Every value
 * is escaped.
 */
const { esc } = require("./invoice_pipeline_report");
const { displayDate } = require("../usecase/attendance_missing_telegram");

/** What is left to do about the row. An approved correction is no longer a row at all. */
const actionText = (row) => (row.correction_request_pending ? "Waiting for approval" : "To be corrected");

/** "5 missing punches, 3 employees" */
function countText(rows) {
  const people = new Set(rows.map((r) => r.employee_id)).size;
  return `${rows.length} missing punch${rows.length === 1 ? "" : "es"}, ${people} employee${people === 1 ? "" : "s"}`;
}

function captionText({ store, date, rows }) {
  return [`Missing punches not corrected, up to ${displayDate(date)}`, store, countText(rows)].join("\n");
}

function buildHtml({ store, date, rows, logoDataUri = null }) {
  const lines = rows
    .map((r, i) => {
      const pending = Boolean(r.correction_request_pending);
      return `<tr>
  <td class="num">${i + 1}</td>
  <td class="nw">${esc(displayDate(r.attendance_date))}</td>
  <td class="num">${esc(r.employee_id)}</td>
  <td class="name">${esc(r.employee_name || "—")}</td>
  <td>${esc(r.designation_name || "—")}</td>
  <td>${esc(r.shift_name || "—")}</td>
  <td>${esc((r.punch_times || []).join(", ") || "—")}</td>
  <td class="${pending ? "wait" : "todo"}">${esc(actionText(r))}</td>
</tr>`;
    })
    .join("\n");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Missing punch — ${esc(store)} — ${esc(displayDate(date))}</title>
<style>
  @page { size: A4; margin: 10mm; }
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; color: #1a202c; font-size: 11px; margin: 0; }
  header { display: flex; justify-content: space-between; align-items: center; padding: 0 0 10px; border-bottom: 3px solid #553c9a; margin-bottom: 12px; }
  .brand { display: flex; align-items: center; }
  .logo { width: 178px; height: 48px; overflow: hidden; flex: none; }
  .logo img { height: 48px; margin-left: -31px; display: block; }
  .title { border-left: 1px solid #cbd5e0; margin-left: 14px; padding-left: 14px; }
  h1 { font-size: 19px; margin: 0; color: #322659; }
  .store { font-size: 13px; font-weight: bold; margin-top: 3px; }
  .meta { text-align: right; line-height: 1.5; color: #4a5568; }
  .meta .day { font-size: 13px; font-weight: bold; color: #1a202c; }
  p.note { margin: 0 0 10px; color: #4a5568; }
  table { width: 100%; border-collapse: collapse; border: 1.5px solid #4a5568; }
  thead { display: table-header-group; }
  th { text-align: left; font-size: 9.5px; text-transform: uppercase; background: #e2e8f0; border: 1px solid #718096; padding: 5px; }
  td { border: 1px solid #a0aec0; padding: 5px; vertical-align: top; }
  tr { page-break-inside: avoid; }
  .nw { white-space: nowrap; } .num { text-align: right; } .name { font-weight: bold; }
  .todo { color: #c53030; font-weight: bold; } .wait { color: #c05621; }
</style></head>
<body>
<header>
  <div class="brand">${logoDataUri ? `<div class="logo"><img src="${esc(logoDataUri)}" alt="Daily Needs"></div><div class="title">` : "<div>"}<h1>Missing Punch</h1><div class="store">${esc(store)}</div></div></div>
  <div class="meta"><div class="day">Up to ${esc(displayDate(date))}</div>${esc(countText(rows))}</div>
</header>
<p class="note">An IN or OUT punch is missing on each date below. Please submit the attendance correction. A date stays on this list every day until its correction is approved.</p>
<table>
<thead><tr><th class="num">#</th><th>Date</th><th class="num">Emp ID</th><th>Name</th><th>Designation</th><th>Shift</th><th>Punches recorded</th><th>Correction</th></tr></thead>
<tbody>
${lines}
</tbody>
</table>
</body></html>`;
}

module.exports = { captionText, buildHtml };
