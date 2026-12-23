/**
 * Google Reviews - shared constants. See docs/google-reviews.md.
 *
 *   GOOGLE_REVIEWS_CLIENT_ID       OAuth client id
 *   GOOGLE_REVIEWS_CLIENT_SECRET   OAuth client secret
 *   GOOGLE_REVIEWS_REDIRECT_URI    default https://api.dnds.co.in/google-reviews/oauth/callback
 *   GOOGLE_REVIEWS_TOKEN_KEY       32 bytes as 64 hex characters; encrypts the refresh token
 *   GOOGLE_REVIEWS_SYNC_ENABLED    "true" to run the scheduled sync. DEFAULT OFF
 *   GOOGLE_REVIEWS_POST_ENABLED    "true" to allow posting to Google. DEFAULT OFF
 *   GOOGLE_REVIEWS_CONTACT_PHONE   default 74022 99999
 *   GOOGLE_REVIEWS_PAGE_URL        where the sign-in returns to, default https://dnds.co.in/google-reviews
 *
 * Unset or malformed settings never stop the app: the page says what is missing.
 */

const STATUS = Object.freeze({
  DRAFT: "DRAFT",
  POSTING: "POSTING",
  POSTED: "POSTED",
  FAILED: "FAILED",
  SKIPPED: "SKIPPED",
  STALE: "STALE",
});

const ACTION = Object.freeze({ REPLY: "REPLY", EDIT: "EDIT", DELETE: "DELETE" });

const SKIP_REASON = Object.freeze({
  MANUAL: "Skipped by hand",
  REPLIED_ON_GOOGLE: "Already replied on Google",
  REVIEW_DELETED: "Review deleted on Google",
});

const PERMISSION = Object.freeze({
  VIEW: "view_google_reviews",
  REPLY: "reply_google_reviews",
  MANAGE: "manage_google_reviews",
});

/** The outlets' store codes on Google, equal to outlets.outlet_nickname. */
const STORE_CODES = Object.freeze(["DN1", "DN2", "DN3", "DN4", "DN5"]);

const CALLBACK_PATH = "/google-reviews/oauth/callback";

const LIMITS = Object.freeze({
  REPLY_MAX_BYTES: 4096, // Google's limit, in BYTES (a Tamil letter is 3)
  CACHE_MAX_AGE_DAYS: 25, // Google allows 30
  FULL_SYNC_MAX_AGE_MS: 26 * 60 * 60 * 1000, // an hourly run becomes a full one after this
  STATE_TTL_MS: 10 * 60 * 1000,
  // A POSTING row older than this is checked against Google by the recovery job.
  STALE_POSTING_MS: 5 * 60 * 1000,
  AUTO_DRAFTS_PER_RUN: 25,
  MAX_PAGES: 400,
});

function tokenKey(env) {
  const raw = String(env.GOOGLE_REVIEWS_TOKEN_KEY || "").trim();
  return /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : null;
}

function config(env = process.env) {
  const s = (name, fallback = "") => String(env[name] || "").trim() || fallback;
  const on = (name) => s(name).toLowerCase() === "true";
  const key = tokenKey(env);
  const missing = [];
  if (!s("GOOGLE_REVIEWS_CLIENT_ID")) missing.push("GOOGLE_REVIEWS_CLIENT_ID");
  if (!s("GOOGLE_REVIEWS_CLIENT_SECRET")) missing.push("GOOGLE_REVIEWS_CLIENT_SECRET");
  if (!key) missing.push("GOOGLE_REVIEWS_TOKEN_KEY (64 hex characters)");
  return {
    clientId: s("GOOGLE_REVIEWS_CLIENT_ID"),
    clientSecret: s("GOOGLE_REVIEWS_CLIENT_SECRET"),
    redirectUri: s("GOOGLE_REVIEWS_REDIRECT_URI", `https://api.dnds.co.in${CALLBACK_PATH}`),
    tokenKey: key,
    syncEnabled: on("GOOGLE_REVIEWS_SYNC_ENABLED"),
    postEnabled: on("GOOGLE_REVIEWS_POST_ENABLED"),
    contactPhone: s("GOOGLE_REVIEWS_CONTACT_PHONE", "74022 99999"),
    pageUrl: s("GOOGLE_REVIEWS_PAGE_URL", "https://dnds.co.in/google-reviews"),
    missing,
  };
}

module.exports = { STATUS, ACTION, SKIP_REASON, PERMISSION, STORE_CODES, CALLBACK_PATH, LIMITS, config };
