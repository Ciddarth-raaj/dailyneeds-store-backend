const express = require("express");
const { requireAdmin } = require("../middlewares/admin_only");
const respondError = require("../utils/http");

/** Answer before a proxy gives up on the request; the sending carries on. */
const ANSWER_WITHIN_MS = 45 * 1000;

/**
 * POST /attendance/missing-punch-store-report/send - the 9:30 am missing punch
 * PDFs, sent to every store team group NOW. Administrators only, because it
 * messages real groups.
 *
 * Its own router, because routes/attendance_missing.js is read-only by design.
 */
module.exports = (report, { answerWithinMs = ANSWER_WITHIN_MS } = {}) => {
  const router = express.Router();
  router.post("/attendance/missing-punch-store-report/send", requireAdmin, async (req, res) => {
    let timer;
    try {
      const work = report.run();
      const later = new Promise((resolve) => {
        timer = setTimeout(
          () => resolve({ code: 202, msg: "Still sending. Check the store groups in a few minutes." }),
          answerWithinMs
        );
      });
      const r = await Promise.race([work, later]);
      if (r.code === 202) work.catch((err) => console.error("[missing_punch_store_report] manual send", err));
      // `code` carries the outcome; a store that was missed is named in `msg`.
      res.json({ code: r.code, msg: r.msg, sent: r.sent || [], row_count: r.row_count === undefined ? null : r.row_count });
    } catch (err) {
      respondError(res, err);
    } finally {
      clearTimeout(timer);
    }
  });
  return { getRouter: () => router };
};
