const fs = require("fs");
const path = require("path");
const logger = require("../utils/logger");
const R = require("../utils/missing_punch_report");
const { STORE_TEAM_TELEGRAM_CHAT_IDS } = require("../constants/telegram");
const { WAREHOUSE_OUTLET_ID } = require("../constants/outlets");
const { addDays } = require("../utils/attendance_engine");
const { istToday } = require("../utils/istDate");

/** The owner's start date: every punch missed since then is shown until fixed. */
const START_DATE = "2026-12-01";

const A4 = { format: "A4", printBackground: true, preferCSSPageSize: true, margin: { top: "10mm", bottom: "10mm", left: "10mm", right: "10mm" } };

/** A group in Master -> Telegram Groups gets its store's PDF when "Used for" mentions this. */
const GROUP_USED_FOR = "missing punch";

/** The Daily Needs logo as a data URI (the payslip's copy), or null without it. */
function loadLogo() {
  try {
    const file = path.join(__dirname, "..", "assets", "payslip", "dnds-logo.png");
    return `data:image/png;base64,${fs.readFileSync(file).toString("base64")}`;
  } catch (err) {
    return null;
  }
}

/**
 * The 9:30 am missing punch PDFs: every Missing Attendance day from START_DATE
 * to yesterday - the report screen's own population - split by store, each store's list sent to that store's own Telegram group.
 *
 * A STORE'S LIST GOES ONLY TO THAT STORE. The group is the active one in
 * Master -> Telegram Groups with that Outlet and "Missing punch" in "Used
 * for", else the store's team group in constants/telegram.js. A registered group with no Outlet is never used: there is
 * no saying whose list it should get.
 *
 * SHOWN EVERY DAY UNTIL FIXED. An approved correction makes the day complete,
 * so it leaves the list by itself. A payroll-locked month is left out: nobody
 * can correct it any more, so it would be shown forever.
 *
 * A store with nothing missing gets no message. One store failing does not
 * stop the others.
 */
class MissingPunchStoreReport {
  constructor({ attendanceMissingUsecase, findPayrollLockedPeriods, registryRepo, outletRepo, pdf, telegram }) {
    this.attendanceMissing = attendanceMissingUsecase;
    this.findPayrollLockedPeriods = findPayrollLockedPeriods;
    this.registryRepo = registryRepo;
    this.outletRepo = outletRepo;
    this.pdf = pdf;
    this.telegram = telegram;
    this.logo = loadLogo();
    this.running = false;
  }

  /** Map of outlet_id -> chat id. */
  async destinations() {
    const chats = new Map();
    for (const o of (await this.outletRepo.get()) || []) {
      const id = Number(o.outlet_id);
      const key = id === WAREHOUSE_OUTLET_ID ? "WAREHOUSE" : String(o.outlet_code || "").trim().toUpperCase();
      const chat = STORE_TEAM_TELEGRAM_CHAT_IDS[key];
      if (chat) chats.set(id, chat);
    }
    const groups = (await this.registryRepo.getAll({ is_active: true })) || [];
    // Newest first, so walk backwards and let the newest win.
    for (const g of [...groups].reverse()) {
      const usedFor = String(g.used_for || "").toLowerCase().replace(/[\s-]+/g, " ");
      if (g.outlet_id && g.chat_id && usedFor.includes(GROUP_USED_FOR)) chats.set(Number(g.outlet_id), g.chat_id);
    }
    return chats;
  }

  /** The uncorrected days, oldest first, that can still be corrected. */
  async openRows(on, date) {
    // The report answers at most MAX_RANGE_DAYS at a time.
    const data = [];
    for (let from = START_DATE; from <= date; from = addDays(from, this.attendanceMissing.MAX_RANGE_DAYS)) {
      const end = addDays(from, this.attendanceMissing.MAX_RANGE_DAYS - 1);
      const part = await this.attendanceMissing.findMissingAttendance({
        from_date: from,
        to_date: end < date ? end : date,
        today: on,
        store_ids: null,
        department_id: null,
        employee_id: null,
        work_shift_id: null,
        search: null,
      });
      data.push(...part.data);
    }
    if (!data.length) return data;
    const key = (id, year, month) => `${Number(id)}:${Number(year)}:${Number(month)}`;
    const locked = new Set(
      (await this.findPayrollLockedPeriods(data)).map((p) => key(p.employee_id, p.year, p.month))
    );
    return data.filter((r) => !locked.has(key(r.employee_id, r.attendance_date.slice(0, 4), r.attendance_date.slice(5, 7))));
  }

  /** One run at a time, so the button and the 9:30 am job cannot both send. */
  async run(options) {
    if (this.running) return { code: 409, msg: "The missing punch PDFs are already being sent" };
    this.running = true;
    try {
      return await this.send(options);
    } finally {
      this.running = false;
    }
  }

  async send({ today = null } = {}) {
    const on = today || istToday();
    const date = addDays(on, -1);
    const data = await this.openRows(on, date);
    if (!data.length) return { code: 200, msg: "No missing punches", date, row_count: 0, sent: [], warnings: [] };

    const stores = new Map();
    for (const row of data) {
      const id = row.store_id || null;
      if (!stores.has(id)) stores.set(id, { id, name: row.outlet_name || (id ? `Store ${id}` : "No store"), rows: [] });
      stores.get(id).rows.push(row);
    }

    const chats = await this.destinations();
    const warnings = [];
    const ready = [];
    for (const s of stores.values()) {
      if (s.id && chats.has(s.id)) ready.push(s);
      else warnings.push(`${s.name}: no Telegram group set, ${s.rows.length} missing punch(es) not sent`);
    }

    const sent = [];
    const failed = [];
    if (ready.length) {
      await this.pdf.withBrowser(async (session) => {
        for (const s of ready) {
          try {
            const report = { store: s.name, date, rows: s.rows, logoDataUri: this.logo };
            const file = await session.renderPdf(R.buildHtml(report), A4);
            await this.telegram.sendDocumentBuffer(chats.get(s.id), file, `Missing_punch_${s.name}_${date}.pdf`, R.captionText(report));
            sent.push(s.name);
          } catch (err) {
            failed.push(`${s.name}: ${err.message}`);
            logger.Log({
              level: logger.LEVEL.ERROR,
              component: "USECASE.MISSING_PUNCH_STORE_REPORT",
              code: "USECASE.MISSING_PUNCH_STORE_REPORT.SEND",
              description: err.toString(),
              category: "",
              ref: { store_id: s.id, date },
            });
          }
        }
      });
    }

    const problems = [...failed, ...warnings];
    return {
      // Any store not reached makes the run show as failed in the sync log.
      code: problems.length ? 502 : 200,
      msg: [`Sent to ${sent.length} of ${stores.size} store(s) for ${date}`, ...problems].join("; "),
      date,
      row_count: data.length,
      sent,
      warnings: problems,
    };
  }
}

module.exports = (deps) => new MissingPunchStoreReport(deps);
