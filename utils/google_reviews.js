/** Google Reviews: pure helpers. No database, no network. */
const { STORE_CODES, PERMISSION } = require("../constants/google_reviews");
const { isActiveEmployeeRow, branchIds } = require("./employee_branch_scope");

const STARS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

const byteLength = (s) => Buffer.byteLength(String(s === null || s === undefined ? "" : s), "utf8");

/** Google may change line endings or trim; that is still the same reply. */
const normaliseText = (s) => String(s === null || s === undefined ? "" : s).replace(/\r\n?/g, "\n").trim();
const sameText = (a, b) => normaliseText(a) === normaliseText(b);

/**
 * What the customer wrote, out of Google's translated string. Two layouts:
 *   "<translation text>\n\n(Original)\n<original>"  with "(Translated by Google)" first
 *   "<original>\n\n(Translated by Google)\n<translation>"
 */
function originalText(comment) {
  const s = String(comment || "");
  const t = s.indexOf("(Translated by Google)");
  if (t === -1) return s.trim();
  const o = s.indexOf("(Original)");
  if (o > t) return s.slice(o + "(Original)".length).trim();
  return s.slice(0, t).trim() || s.trim();
}

const toDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

const cut = (v, n) => (v === null || v === undefined ? null : Array.from(String(v)).slice(0, n).join(""));

/** A Google Review object as a google_review row. Profile photos are dropped. */
function toRow(review, locationId, fetchedAt) {
  const reply = review.reviewReply || null;
  const reviewer = review.reviewer || {};
  return {
    review_id: String(review.reviewId || String(review.name || "").split("/").pop()),
    location_id: locationId,
    reviewer_name: reviewer.isAnonymous ? null : cut(reviewer.displayName, 255) || null,
    star_rating: STARS[review.starRating] || null,
    comment: review.comment ? String(review.comment) : null,
    review_created_at: toDate(review.createTime),
    review_updated_at: toDate(review.updateTime),
    review_update_time: review.updateTime ? String(review.updateTime).slice(0, 40) : null,
    reply_text: reply ? String(reply.comment || "") : null,
    reply_updated_at: reply ? toDate(reply.updateTime) : null,
    reply_state: reply && reply.reviewReplyState ? String(reply.reviewReplyState).slice(0, 40) : null,
    policy_violation: reply && reply.policyViolation ? String(reply.policyViolation).slice(0, 80) : null,
    fetched_at: fetchedAt,
  };
}

const time = (v) => (v ? new Date(v).getTime() : 0);

/** Has anything on Google changed since the cached row? DATETIME keeps seconds. */
function hasChanged(cached, row) {
  if (!cached) return true;
  return (
    cached.review_update_time !== row.review_update_time ||
    cached.reply_text !== row.reply_text ||
    (cached.reply_state || null) !== row.reply_state ||
    (cached.policy_violation || null) !== row.policy_violation ||
    Math.abs(time(cached.reply_updated_at) - time(row.reply_updated_at)) > 1000
  );
}

const cleanCode = (v) => String(v || "").trim().toUpperCase();
const isOutletCode = (v) => STORE_CODES.includes(cleanCode(v));

/** outlet_id for a store code, or null unless exactly one outlet has it. */
function matchOutlet(storeCode, outlets) {
  const code = cleanCode(storeCode);
  if (!code) return null;
  const hits = outlets.filter((o) => cleanCode(o.outlet_nickname) === code);
  return hits.length === 1 ? Number(hits[0].outlet_id) : null;
}

class ForbiddenError extends Error {
  constructor(message, reason) {
    super(message);
    this.name = "ForbiddenError";
    this.reason = reason;
  }
}

/**
 * What this caller may see and do.
 *
 *   reply_google_reviews or manage_google_reviews (or administrator)  all outlets
 *   view_google_reviews only                                          own outlet
 *
 * The branch is read live from Employee Master, never from the login token.
 * No employee record, not active, or no branch is REFUSED. HR's
 * employee_scope_all_branches key is deliberately not consulted: it is about
 * employee records.
 */
async function resolveViewer(actor, branchRepo) {
  const holds = (key) => actor.isAdmin === true || (actor.permissions || []).includes(key);
  const canReply = holds(PERMISSION.REPLY);
  const canManage = holds(PERMISSION.MANAGE);
  const base = {
    userId: actor.userId === undefined ? null : actor.userId,
    employeeId: actor.employeeId === undefined ? null : actor.employeeId,
    canReply,
    canManage,
  };
  if (canReply || canManage) return { ...base, outletIds: null };
  if (!holds(PERMISSION.VIEW)) throw new ForbiddenError("You cannot see Google reviews", "NO_PERMISSION");
  if (!base.employeeId) {
    throw new ForbiddenError("Your login has no employee record, so no outlet can be shown", "NO_EMPLOYEE_RECORD");
  }
  const row = await branchRepo.getActorBranches(base.employeeId);
  if (!row || !isActiveEmployeeRow(row)) {
    throw new ForbiddenError("Your employee record is not active", "EMPLOYEE_INACTIVE");
  }
  const ids = branchIds(row.store_ids || []);
  if (!ids.length) {
    throw new ForbiddenError("No outlet is set for you in Employee Master", "NO_BRANCH_ASSIGNED");
  }
  return { ...base, outletIds: ids };
}

module.exports = {
  STARS,
  byteLength,
  normaliseText,
  sameText,
  originalText,
  toRow,
  hasChanged,
  isOutletCode,
  matchOutlet,
  resolveViewer,
  ForbiddenError,
};
