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

function captionText({ store, date, rows }) {
  return [
    `Missing punch - ${displayDate(date)}`,
    store,
    `${rows.length} employee${rows.length === 1 ? "" : "s"}`,
  ].join("\n");
}

function buildHtml({ store, date, rows, logoDataUri = null }) {
  const lines = rows
    .map((r, i) => {
      const pending = Boolean(r.correction_request_pending);
      return `<tr>
  <td class="num">${i + 1}</td>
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
  .num { text-align: right; } .name { font-weight: bold; }
  .todo { color: #c53030; font-weight: bold; } .wait { color: #c05621; }
</style></head>
<body>
<header>
  <div class="brand">${logoDataUri ? `<div class="logo"><img src="${esc(logoDataUri)}" alt="Daily Needs"></div><div class="title">` : "<div>"}<h1>Missing Punch</h1><div class="store">${esc(store)}</div></div></div>
  <div class="meta"><div class="day">${esc(displayDate(date))}</div>${rows.length} employee${rows.length === 1 ? "" : "s"}</div>
</header>
<p class="note">These employees have an IN or OUT punch missing for this date. Please submit the attendance correction.</p>
<table>
<thead><tr><th class="num">#</th><th class="num">Emp ID</th><th>Name</th><th>Designation</th><th>Shift</th><th>Punches recorded</th><th>Correction</th></tr></thead>
<tbody>
${lines}
</tbody>
</table>
</body></html>`;
}

module.exports = { captionText, buildHtml };
