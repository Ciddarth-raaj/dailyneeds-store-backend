/**
 * Send the missing punch PDFs to the store team groups NOW - the same job the
 * 9:30 am cron runs. THIS SENDS REAL MESSAGES. Run on the server:
 *
 *   cd ~/dailyneeds-store-backend && NODE_ENV=production node scripts/attendance/send-missing-punch-report.js
 *
 * Paths are relative to the repository root so it can also be piped to `node -`.
 */
const path = require("path");
const load = (file) => require(path.join(process.cwd(), file));

(async () => {
  global.env = process.env.NODE_ENV === undefined ? "development" : process.env.NODE_ENV; // drivers/mysql
  load("constants/telegram"); // reads .env
  const telegram = load("services/telegram")();
  if (!telegram.isConfigured()) throw new Error("TELEGRAM_BOT_TOKEN is not set; nothing sent");
  if (process.env.IS_TEST === "true") throw new Error("IS_TEST is true: this would go to the test chat; nothing sent");

  const mysql = await load("drivers/mysql")().connect();
  const db = mysql.connection;
  const dashboard = load("usecase/attendance_dashboard")(load("repository/attendance_dashboard")(db));
  const calculation = load("usecase/attendance_calculation")(load("repository/attendance_calculation")(db));
  const report = load("usecase/missing_punch_store_report")({
    attendanceMissingUsecase: load("usecase/attendance_missing")(load("repository/attendance_missing")(db), dashboard),
    findPayrollLockedPeriods: (rows) => calculation.findPayrollLockedPeriodsBulk(rows),
    registryRepo: load("repository/telegram_group_registry")(db),
    outletRepo: load("repository/outlet")(db),
    pdf: load("services/pdf"),
    telegram,
  });
  const r = await report.run();
  // Store names and counts only: this output can end up in a CI log.
  console.log(`RESULT code=${r.code} missing_punches=${r.row_count} sent_to=[${r.sent.join(", ")}]`);
  console.log(`RESULT ${r.msg}`);
  process.exit(r.code === 200 ? 0 : 1);
})().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
});
