const logger = require("../utils/logger");
const {
  STATUS, ACTION, SKIP_REASON, STORE_CODES, LIMITS, config: readConfig,
} = require("../constants/google_reviews");
const { encrypt, decrypt, sha256, randomHex } = require("../services/google_reviews_crypto");
const {
  byteLength, sameText, originalText, toRow, hasChanged, isOutletCode, matchOutlet, ForbiddenError,
} = require("../utils/google_reviews");

/**
 * GOOGLE REVIEWS (docs/google-reviews.md).
 *
 *   sync     reads reviews into a 30-day-rule cache, closes drafts that no
 *            longer apply, drafts replies for NEW unanswered reviews
 *   approve  the ONLY way a reply reaches Google: one person approving one
 *            exact text. No setting, job or flag posts by itself.
 *
 * AFTER A TIMEOUT nobody knows whether Google took the reply, so Google is
 * read: there -> POSTED, not there -> FAILED, cannot tell -> stays POSTING and
 * the recovery job asks again. It is never sent a second time on its own.
 *
 * `viewer` (utils/google_reviews.js#resolveViewer) carries the caller's scope:
 * outletIds null = all outlets.
 *
 * Logs carry ids and codes: no review text, names, tokens or sign-in codes.
 */

const named = (name) =>
  class extends Error {
    constructor(message) {
      super(message);
      this.name = name;
    }
  };
const BusinessRuleError = named("BusinessRuleError");
const NotFoundError = named("NotFoundError");
const ConflictError = named("ConflictError");

const RECONNECT = "The Google connection has stopped working. Reconnect Google first.";

/** Why a sign-in was refused; the code goes back to the page, never the detail. */
const CONNECT_ERROR = Object.freeze({
  DENIED: "DENIED",
  BAD_STATE: "BAD_STATE",
  NOT_CONFIGURED: "NOT_CONFIGURED",
  NO_REFRESH_TOKEN: "NO_REFRESH_TOKEN",
  WRONG_ACCOUNT: "WRONG_ACCOUNT",
  GOOGLE_ERROR: "GOOGLE_ERROR",
});

class GoogleReviewsUsecase {
  /**
   * deps.google   services/google_business_client.createGoogleBusiness()
   * deps.drafter  services/google_review_drafter.createDrafter()
   */
  constructor(repo, deps) {
    this.repo = repo;
    this.google = deps.google;
    this.drafter = deps.drafter;
    this.env = deps.env || process.env;
    this.now = deps.now || (() => new Date());
    this.sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.running = null; // the sync in progress: one lock for the cron and "Sync now"
    this.recovering = false;
    this.cachedSession = null;
  }

  config() {
    return readConfig(this.env);
  }

  log(code, description, ref = {}, level = logger.LEVEL.ERROR) {
    logger.Log({
      level,
      component: "USECASE.GOOGLE_REVIEWS",
      code: `USECASE.GOOGLE_REVIEWS.${code}`,
      description: String(description).slice(0, 500),
      category: "",
      ref,
    });
  }

  // ----------------------------------------------------------- connection

  /** { api, account } for the saved connection, or a refusal in plain words. */
  async session() {
    const cfg = this.config();
    if (cfg.missing.length) throw new BusinessRuleError("Google Reviews is not set up on the server yet.");
    const c = await this.repo.getConnection();
    if (!c || !c.status) throw new BusinessRuleError("Google is not connected yet.");
    if (c.status !== "CONNECTED") throw new BusinessRuleError(RECONNECT);
    const id = sha256(Buffer.from(c.refresh_token_enc).toString("hex") + cfg.clientId);
    if (!this.cachedSession || this.cachedSession.id !== id) {
      const refreshToken = decrypt({ enc: c.refresh_token_enc, iv: c.refresh_token_iv, tag: c.refresh_token_tag }, cfg.tokenKey);
      if (!refreshToken) {
        await this.repo.markBroken("The saved Google sign-in cannot be read (GOOGLE_REVIEWS_TOKEN_KEY changed?)");
        throw new BusinessRuleError(RECONNECT);
      }
      this.cachedSession = {
        id,
        api: this.google.session({ clientId: cfg.clientId, clientSecret: cfg.clientSecret, refreshToken }),
      };
    }
    return { api: this.cachedSession.api, account: c.account_name, connection: c };
  }

  /** Every Google failure passes here: a withdrawn sign-in stops everything. */
  async onGoogleError(err) {
    if (err && err.code === "invalid_grant") {
      this.cachedSession = null;
      await this.repo.markBroken("Google says the sign-in is no longer valid (invalid_grant)");
      return true;
    }
    return false;
  }

  /** A Google failure as an answer for the person waiting (never a 5xx: the web app hides those). */
  async refuse(err, what) {
    if (!err || err.name !== "GoogleError") throw err;
    if (await this.onGoogleError(err)) throw new BusinessRuleError(RECONNECT);
    this.log("GOOGLE", `${what}: ${err.message}`);
    throw new BusinessRuleError(`${what}. ${err.message}`);
  }

  async startConnect(viewer) {
    this.need(viewer.canManage);
    const cfg = this.config();
    if (cfg.missing.length) throw new BusinessRuleError(`Missing on the server: ${cfg.missing.join(", ")}`);
    const state = randomHex(32);
    await this.repo.saveState({
      hash: sha256(state),
      userId: viewer.userId,
      expires: new Date(this.now().getTime() + LIMITS.STATE_TTL_MS),
    });
    return { code: 200, url: this.google.authUrl({ clientId: cfg.clientId, redirectUri: cfg.redirectUri, state }) };
  }

  /**
   * Google's redirect after the sign-in. Never throws: returns the page
   * address to send the browser to, carrying at most a short error code.
   */
  async finishConnect({ code, state, error }) {
    const cfg = this.config();
    const back = (e) => `${cfg.pageUrl}?${e ? `connect_error=${e}` : "connected=1"}`;
    try {
      // The state is used up first, whatever else is wrong with the request.
      const userId = state ? await this.repo.consumeState(sha256(state), this.now()) : null;
      if (!userId) return back(CONNECT_ERROR.BAD_STATE);
      if (error || !code) return back(CONNECT_ERROR.DENIED);
      if (cfg.missing.length) return back(CONNECT_ERROR.NOT_CONFIGURED);

      const { refreshToken } = await this.google.exchangeCode({
        clientId: cfg.clientId, clientSecret: cfg.clientSecret, redirectUri: cfg.redirectUri, code,
      });
      if (!refreshToken) return back(CONNECT_ERROR.NO_REFRESH_TOKEN);

      const api = this.google.session({ clientId: cfg.clientId, clientSecret: cfg.clientSecret, refreshToken });
      const found = await this.findOutletAccount(api);
      if (!found) return back(CONNECT_ERROR.WRONG_ACCOUNT);

      await this.repo.saveConnection({
        account_name: found.account.name,
        account_title: found.account.accountName || null,
        ...encrypt(refreshToken, cfg.tokenKey),
        userId,
        now: this.now(),
      });
      this.cachedSession = null;
      await this.saveListings(found.listings);
      return back(null);
    } catch (err) {
      // GoogleError and the repository's errors are already free of secrets.
      this.log("CONNECT", err && (err.name === "GoogleError" || err.code) ? err.message : "Sign-in failed");
      return back(CONNECT_ERROR.GOOGLE_ERROR);
    }
  }

  /** The account (personal or group) that holds all five outlets, or null. */
  async findOutletAccount(api) {
    for (const account of await api.listAccounts()) {
      const listings = await api.listLocations(account.name);
      const codes = new Set(listings.map((l) => String(l.storeCode || "").trim().toUpperCase()));
      if (STORE_CODES.every((c) => codes.has(c))) return { account, listings };
    }
    return null;
  }

  /** Store the outlet listings and match new ones to outlets. The warehouse has no outlet code. */
  async saveListings(listings) {
    const known = new Set((await this.repo.listLocations()).map((l) => l.location_name));
    const ours = listings.filter((l) => isOutletCode(l.storeCode) || known.has(l.name));
    if (!ours.length) return;
    for (const l of ours) {
      await this.repo.upsertLocation({
        location_name: l.name,
        title: l.title || null,
        store_code: String(l.storeCode || "").trim().slice(0, 64) || null,
        place_id: (l.metadata && l.metadata.placeId) || null,
      });
    }
    await this.repo.deactivateLocationsExcept(ours.map((l) => l.name));

    const [locations, outlets] = [await this.repo.listLocations({ activeOnly: true }), await this.repo.listOutlets()];
    const codeCount = (c) => locations.filter((l) => String(l.store_code || "").toUpperCase() === String(c || "").toUpperCase()).length;
    for (const l of locations) {
      if (l.outlet_id !== null || l.outlet_set_by !== null) continue;
      const outletId = matchOutlet(l.store_code, outlets);
      // Two listings with one code, or an outlet already taken: left for a person.
      if (outletId && codeCount(l.store_code) === 1) await this.repo.autoSetOutlet(l.location_id, outletId);
    }
  }

  async setLocationOutlet(viewer, locationId, outletId) {
    this.need(viewer.canManage);
    const locations = await this.repo.listLocations();
    if (!locations.some((l) => l.location_id === locationId)) throw new NotFoundError("That listing does not exist");
    if (outletId !== null) {
      if (!(await this.repo.listOutlets()).some((o) => Number(o.outlet_id) === outletId)) {
        throw new BusinessRuleError("That outlet does not exist");
      }
      if (locations.some((l) => l.location_id !== locationId && Number(l.outlet_id) === outletId)) {
        throw new BusinessRuleError("Another Google listing is already matched to that outlet");
      }
    }
    await this.repo.setOutlet(locationId, outletId, viewer.userId);
    return { code: 200 };
  }

  // ----------------------------------------------------------------- sync

  /**
   * One sync at a time. Returns null when one is already running, unless
   * `wait` (the daily full read must not be lost to an hourly one).
   */
  async sync({ full = false, wait = false } = {}) {
    while (this.running) {
      if (!wait) return null;
      await this.running.catch(() => {});
    }
    this.running = this._sync(full);
    try {
      return await this.running;
    } finally {
      this.running = null;
    }
  }

  /** "Sync now": starts in the background, because a full read takes minutes. */
  async syncNow(viewer, { full = false } = {}) {
    this.need(viewer.canManage);
    await this.session(); // refuse now when not connected
    if (this.running) return { code: 200, started: false, msg: "A sync is already running" };
    this.sync({ full }).catch((err) => this.log("SYNC", err.message));
    return { code: 200, started: true };
  }

  async _sync(full) {
    await this.purge();
    const { api, account, connection } = await this.session();
    const result = { ok: 0, failed: 0 };

    if (full) {
      try {
        await this.saveListings(await api.listLocations(account));
      } catch (err) {
        if (await this.onGoogleError(err)) return result;
        this.log("LISTINGS", err.message);
      }
    }
    for (const loc of await this.repo.listLocations({ activeOnly: true })) {
      // A missed night (server down) is made up by the next hourly run.
      const last = loc.last_full_sync_at ? new Date(loc.last_full_sync_at).getTime() : 0;
      const doFull = full || this.now().getTime() - last > LIMITS.FULL_SYNC_MAX_AGE_MS;
      try {
        await this.syncLocation(api, account, loc, doFull);
        result.ok += 1;
      } catch (err) {
        result.failed += 1;
        await this.repo.saveSyncError(loc.location_id, err.message);
        this.log("OUTLET", err.message, { location_id: loc.location_id });
        if (await this.onGoogleError(err)) return result;
      }
    }
    await this.autoDraft(connection);
    return result;
  }

  async syncLocation(api, account, loc, full) {
    const started = this.now();
    started.setMilliseconds(0); // DATETIME holds whole seconds
    let pageToken;
    // Distinct ids: a review edited mid-read moves to the top, so one is read
    // twice and one not at all. Counting rows would hide that.
    const seen = new Set();
    let total = null;
    const tokens = new Set();

    for (let page = 1; ; page++) {
      const res = await api.listReviews(account, loc.location_name, pageToken);
      const reviews = res.reviews || [];
      if (page === 1) {
        total = Number.isFinite(res.totalReviewCount) ? res.totalReviewCount : null;
        if (total !== null) {
          await this.repo.saveLocationTotals(loc.location_id, {
            average_rating: Number.isFinite(res.averageRating) ? res.averageRating : null,
            total_review_count: total,
          });
        }
      }
      const changed = await this.saveReviews(reviews, loc, started);
      reviews.forEach((r) => seen.add(r.reviewId || r.name));
      pageToken = res.nextPageToken;
      if (!pageToken) {
        // The end of the list was reached without an error: this WAS a complete read.
        full = true;
        break;
      }
      if (!full && changed === 0) break;
      if (tokens.has(pageToken) || page >= LIMITS.MAX_PAGES) throw new Error("Google's list of reviews did not end");
      tokens.add(pageToken);
    }

    if (full) {
      // Only a complete read proves a review is gone, and only when Google gave
      // at least as many as it says exist. Otherwise the age limit clears it.
      if (total !== null && seen.size >= total) {
        await this.repo.deleteNotSeenSince(loc.location_id, started);
        await this.repo.skipOrphanDrafts(loc.location_id, SKIP_REASON.REVIEW_DELETED);
      } else {
        this.log("COUNT", `Read ${seen.size} of ${total} reviews; nothing removed`, { location_id: loc.location_id }, logger.LEVEL.WARN);
      }
    }
    await this.repo.saveSyncOk(loc.location_id, started, full);
  }

  /** Cache a page. Returns how many reviews were new or different. */
  async saveReviews(reviews, loc, fetchedAt) {
    const rows = reviews.map((r) => toRow(r, loc.location_id, fetchedAt));
    const ids = rows.map((r) => r.review_id);
    const cached = await this.repo.getReviews(ids);
    const open = new Map((await this.repo.getOpenReplies(ids)).map((p) => [p.review_id, p]));
    let changed = 0;
    for (const row of rows) {
      if (hasChanged(cached.get(row.review_id), row)) changed += 1;
      await this.repo.upsertReview(row);
      if (open.has(row.review_id)) await this.reconcile(open.get(row.review_id), row);
    }
    return changed;
  }

  /** An open DRAFT / FAILED reply against the review as Google has it now. */
  async reconcile(reply, row) {
    if (row.reply_text !== null) {
      if (reply.status === STATUS.FAILED && sameText(reply.final_text, row.reply_text)) {
        await this.repo.failedWasPosted(reply.reply_id, this.now());
      } else {
        await this.repo.skip(reply, SKIP_REASON.REPLIED_ON_GOOGLE);
      }
    } else if (reply.review_update_time !== row.review_update_time) {
      await this.repo.markStale(reply);
    }
  }

  /** The 30-day rule. Runs on its own schedule too, connected or not, sync on or off. */
  async purge() {
    const cutoff = new Date(this.now().getTime() - LIMITS.CACHE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
    const n = await this.repo.purgeOlderThan(cutoff);
    if (n) this.log("PURGE", `Removed ${n} cached reviews past the age limit`, {}, logger.LEVEL.INFO);
    return n;
  }

  // --------------------------------------------------------------- drafts

  /** New reviews only: created after Google was first connected, unanswered, never drafted. */
  async autoDraft(connection) {
    if (!this.drafter.isConfigured() || !connection.first_connected_at) return;
    const reviews = await this.repo.listForAutoDraft(connection.first_connected_at, LIMITS.AUTO_DRAFTS_PER_RUN);
    const outlets = new Map((await this.repo.listLocations()).map((l) => [l.location_id, l.outlet_id]));
    for (const review of reviews) {
      try {
        const d = await this.aiDraft(review, null);
        await this.repo.insertReply({ ...d, ...this.reviewRef(review, outlets.get(review.location_id)), created_by: null });
      } catch (err) {
        // The review still shows; the next run tries again. Stop: the API is probably down.
        this.log("AUTO_DRAFT", err.message);
        return;
      }
    }
  }

  reviewRef(review, outletId) {
    return {
      review_id: review.review_id,
      location_id: review.location_id,
      outlet_id: outletId === undefined ? null : outletId,
      review_update_time: review.review_update_time,
    };
  }

  /** Ask Claude, log the call, return reply columns. draft_text is null when the output was unsafe. */
  async aiDraft(review, employeeId) {
    const d = await this.drafter.draft(review, { phone: this.config().contactPhone });
    const ai_call_id = await this.repo.insertAiCall({ ...d.call, employee_id: employeeId });
    return {
      draft_text: d.draft, final_text: null, language: d.language, needs_attention: d.needs_attention, ai_call_id, is_edited: 0,
    };
  }

  need(ok) {
    if (!ok) throw new ForbiddenError("You do not have permission to do this", "NO_PERMISSION");
  }

  /** The cached review within the caller's outlets. Out of scope looks the same as missing. */
  async reviewFor(viewer, reviewId) {
    const r = await this.repo.getReviewWithReply(reviewId, viewer.outletIds);
    if (!r) throw new NotFoundError("That review was not found");
    return r;
  }

  checkText(text) {
    const t = String(text || "").replace(/\r\n?/g, "\n").trim();
    if (!t) throw new BusinessRuleError("The reply is empty");
    const n = byteLength(t);
    if (n > LIMITS.REPLY_MAX_BYTES) {
      throw new BusinessRuleError(`The reply is too long for Google: ${n} of ${LIMITS.REPLY_MAX_BYTES} bytes (a Tamil letter counts as 3)`);
    }
    return t;
  }

  /** "Draft reply" / "Redraft" (AI), or `text` typed by a person. Posts nothing. */
  async draft(viewer, reviewId, { text } = {}) {
    this.need(viewer.canReply);
    const typed = text === undefined ? null : this.checkText(text);
    const review = await this.reviewFor(viewer, reviewId);
    if (review.reply_text !== null) throw new ConflictError("This review already has a reply on Google");
    const current = review.reply;
    if (current && current.status === STATUS.POSTING) throw new ConflictError("A reply to this review is being posted");

    let d;
    if (typed !== null) {
      d = { draft_text: null, final_text: typed, language: null, needs_attention: current ? current.needs_attention : 0, ai_call_id: null, is_edited: 1 };
    } else {
      if (!this.drafter.isConfigured()) throw new BusinessRuleError("AI drafts are not set up on the server. Type the reply instead.");
      try {
        d = await this.aiDraft(review, viewer.employeeId);
      } catch (err) {
        this.log("DRAFT", err.message);
        throw new BusinessRuleError("The AI could not write a draft just now. Try again, or type the reply.");
      }
      if (!d.draft_text) throw new BusinessRuleError("The AI's draft broke the reply rules, so it was thrown away. Please type the reply.");
    }
    const open = current && (current.status === STATUS.DRAFT || current.status === STATUS.FAILED);
    const saved = open
      ? await this.repo.redraft(current, { ...d, review_update_time: review.review_update_time })
      : await this.repo.insertReply({ ...d, ...this.reviewRef(review, review.outlet_id), created_by: viewer.userId });
    if (!saved) throw new ConflictError("Someone else changed this reply. Reload and look again.");
    return { code: 200 };
  }

  async replyFor(viewer, id) {
    this.need(viewer.canReply);
    const reply = await this.repo.getReply(id);
    if (!reply || reply.action !== ACTION.REPLY) throw new NotFoundError("That reply was not found");
    return reply;
  }

  notOpen(reply) {
    const why = {
      POSTING: "This reply is being posted",
      POSTED: "This reply is already posted",
      SKIPPED: `This reply was closed: ${reply.skip_reason || "skipped"}`,
      STALE: "The customer edited the review after this was drafted. Redraft it first.",
    };
    return new ConflictError(why[reply.status] || "This reply cannot be changed now");
  }

  async edit(viewer, id, text) {
    const reply = await this.replyFor(viewer, id);
    const t = this.checkText(text);
    if (![STATUS.DRAFT, STATUS.FAILED].includes(reply.status)) throw this.notOpen(reply);
    if (!(await this.repo.editDraft(reply, t))) throw new ConflictError("Someone else changed this reply. Reload and look again.");
    return { code: 200 };
  }

  async skipReply(viewer, id) {
    const reply = await this.replyFor(viewer, id);
    if (![STATUS.DRAFT, STATUS.FAILED].includes(reply.status)) throw this.notOpen(reply);
    if (!(await this.repo.skip(reply, SKIP_REASON.MANUAL))) throw new ConflictError("Someone else changed this reply. Reload and look again.");
    return { code: 200 };
  }

  // -------------------------------------------------------------- posting

  needPosting() {
    if (!this.config().postEnabled) throw new BusinessRuleError("Posting to Google is switched off on the server.");
  }

  async locationOf(id) {
    const loc = (await this.repo.listLocations()).find((l) => l.location_id === id);
    if (!loc) throw new NotFoundError("That listing does not exist");
    return loc;
  }

  /** The review from Google now, also refreshed in the cache. Null when it is gone. */
  async liveReview(api, name, loc) {
    let live;
    try {
      live = await api.getReview(name);
    } catch (err) {
      if (err.status === 404) return null;
      return this.refuse(err, "Could not check the review on Google, so nothing was posted");
    }
    const at = this.now();
    at.setMilliseconds(0);
    const row = toRow(live, loc.location_id, at);
    await this.repo.upsertReview(row);
    return row;
  }

  /** Approve and post. `text` is the exact text the person was shown. */
  async approve(viewer, id, text) {
    const reply = await this.replyFor(viewer, id);
    this.needPosting();
    if (![STATUS.DRAFT, STATUS.FAILED].includes(reply.status)) throw this.notOpen(reply);
    const current = reply.final_text !== null ? reply.final_text : reply.draft_text;
    if (current === null || text !== current) {
      throw new ConflictError("The text changed since you opened it. Reload and read it again.");
    }
    this.checkText(text);

    const { api, account } = await this.session();
    const loc = await this.locationOf(reply.location_id);
    const name = this.reviewName(account, loc, reply);
    const live = await this.liveReview(api, name, loc);
    if (!live) {
      await this.repo.skip(reply, SKIP_REASON.REVIEW_DELETED);
      await this.repo.deleteReview(reply.review_id);
      throw new ConflictError("The customer deleted this review, so nothing was posted.");
    }
    if (live.reply_text !== null) {
      await this.reconcile(reply, live);
      if (reply.status === STATUS.FAILED && sameText(text, live.reply_text)) {
        return { code: 200, status: STATUS.POSTED, msg: "The reply was already on Google." };
      }
      throw new ConflictError("This review already has a reply on Google, so nothing was posted.");
    }
    if (live.review_update_time !== reply.review_update_time) {
      await this.repo.markStale(reply);
      throw new ConflictError("The customer edited this review after the reply was drafted. Read it again and redraft.");
    }

    const token = randomHex(16);
    const claimed = await this.repo.claim(reply, { text, token, userId: viewer.userId, now: this.now() });
    if (!claimed) throw new ConflictError("Someone else has just changed or posted this reply. Reload.");
    const row = { ...reply, final_text: text, claim_token: token };
    return this.send(api, name, row, loc, () => api.putReply(name, text));
  }

  reviewName(account, loc, reply) {
    return `${account}/${loc.location_name}/reviews/${reply.review_id}`;
  }

  /** The single place anything is written to Google. `row` is already POSTING under its token. */
  async send(api, name, row, loc, write) {
    try {
      await write();
    } catch (err) {
      if (await this.onGoogleError(err)) {
        await this.repo.finishFailed(row.reply_id, row.claim_token, { code: "RECONNECT", reason: RECONNECT });
        throw new BusinessRuleError(RECONNECT);
      }
      // Anything unexpected is treated as "maybe it went through".
      const refused = err.name === "GoogleError" && !err.uncertain;
      if (refused) {
        await this.repo.finishFailed(row.reply_id, row.claim_token, { code: err.code, reason: err.message });
        this.log("POST", err.message, { reply_id: row.reply_id });
        throw new BusinessRuleError(`Not posted. ${err.message}`);
      }
      this.log("POST", `${err.name === "GoogleError" ? err.message : "Unexpected error"}; checking Google`, { reply_id: row.reply_id });
      return this.settle(api, name, row, loc, [0, 2000, 4000]);
    }
    await this.repo.finishPosted(row.reply_id, row.claim_token, this.now());
    await this.refreshQuietly(api, name, loc);
    return { code: 200, status: STATUS.POSTED, msg: row.action === ACTION.DELETE ? "Reply deleted from Google." : "Posted to Google." };
  }

  /** Show the new reply and its state straight away. A failure here changes nothing. */
  async refreshQuietly(api, name, loc) {
    try {
      const at = this.now();
      at.setMilliseconds(0);
      await this.repo.upsertReview(toRow(await api.getReview(name, { quick: true }), loc.location_id, at));
    } catch (err) {
      this.log("REFRESH", err.name === "GoogleError" ? err.message : "Could not refresh", { location_id: loc.location_id }, logger.LEVEL.WARN);
    }
  }

  /**
   * Did an unconfirmed write reach Google? Asked once per entry in `waits`,
   * because a slow write can land a moment later. "Failed" only when the LAST
   * answer from Google says the reply is not there.
   */
  async settle(api, name, row, loc, waits) {
    const { reply_id: id, claim_token: token } = row;
    const isDelete = row.action === ACTION.DELETE;
    let notThere = false;
    for (const wait of waits) {
      if (wait) await this.sleep(wait);
      let live;
      try {
        live = await api.getReview(name, { quick: true });
      } catch (err) {
        if (err.status === 404) {
          if (row.action === ACTION.REPLY) await this.repo.finishSkipped(id, token, SKIP_REASON.REVIEW_DELETED);
          else await this.repo.finishFailed(id, token, { code: "REVIEW_DELETED", reason: SKIP_REASON.REVIEW_DELETED });
          await this.repo.deleteReview(row.review_id);
          throw new ConflictError("The customer deleted this review.");
        }
        await this.onGoogleError(err);
        notThere = false;
        continue;
      }
      const at = this.now();
      at.setMilliseconds(0);
      const now = toRow(live, loc.location_id, at);
      await this.repo.upsertReview(now);
      const done = isDelete ? now.reply_text === null : now.reply_text !== null && sameText(now.reply_text, row.final_text);
      if (done) {
        await this.repo.finishPosted(id, token, this.now());
        return { code: 200, status: STATUS.POSTED, msg: "Google was slow to answer, but the change is there." };
      }
      if (row.action === ACTION.REPLY && now.reply_text !== null) {
        await this.repo.finishSkipped(id, token, SKIP_REASON.REPLIED_ON_GOOGLE);
        throw new ConflictError("Someone replied to this review on Google at the same time.");
      }
      notThere = true;
    }
    if (notThere) {
      const reason = "Google did not answer in time, and the change is not on Google";
      await this.repo.finishFailed(id, token, { code: "TIMEOUT", reason });
      throw new BusinessRuleError(`${reason}. You can try again.`);
    }
    await this.repo.noteUnconfirmed(id, token);
    return {
      code: 200,
      status: STATUS.POSTING,
      msg: "Google has not confirmed yet. The page will show the result once Google answers; do not post it again.",
    };
  }

  /** POSTING rows left by a restart or an unreachable Google: ask Google, never send. */
  async recoverPosting() {
    if (this.recovering) return;
    this.recovering = true;
    try {
      const rows = await this.repo.listStalePosting(new Date(this.now().getTime() - LIMITS.STALE_POSTING_MS));
      if (!rows.length) return;
      const { api, account } = await this.session();
      for (const row of rows) {
        try {
          const loc = await this.locationOf(row.location_id);
          await this.settle(api, this.reviewName(account, loc, row), row, loc, [0]);
        } catch (err) {
          // Rule and conflict errors are outcomes already recorded on the row.
          if (!["BusinessRuleError", "ConflictError"].includes(err.name)) this.log("RECOVER", err.message, { reply_id: row.reply_id });
        }
      }
    } catch (err) {
      if (err.name !== "BusinessRuleError") this.log("RECOVER", err.message);
    } finally {
      this.recovering = false;
    }
  }

  // ------------------------------------------- changing a posted reply

  /** True when the reply on Google is the one last posted from this page. */
  isOurs(review) {
    const p = review.reply;
    return Boolean(
      review.reply_text !== null && p && p.status === STATUS.POSTED && p.action !== ACTION.DELETE && sameText(p.final_text, review.reply_text)
    );
  }

  /** `text` null deletes. Only for replies posted from this page. */
  async changePosted(viewer, reviewId, text) {
    this.need(viewer.canReply);
    this.needPosting();
    const t = text === null ? null : this.checkText(text);
    const review = await this.reviewFor(viewer, reviewId);
    const foreign = "Only a reply posted from this page can be changed here.";
    if (!this.isOurs(review)) throw new BusinessRuleError(foreign);
    if (t !== null && sameText(t, review.reply_text)) throw new BusinessRuleError("The text is the same as the reply on Google.");

    const { api, account } = await this.session();
    const loc = await this.locationOf(review.location_id);
    const name = this.reviewName(account, loc, review);
    const live = await this.liveReview(api, name, loc);
    if (!live) {
      await this.repo.deleteReview(review.review_id);
      throw new ConflictError("The customer deleted this review.");
    }
    if (!this.isOurs({ ...review, reply_text: live.reply_text })) throw new BusinessRuleError(foreign);

    const now = this.now();
    const row = {
      ...this.reviewRef(live, review.outlet_id),
      action: t === null ? ACTION.DELETE : ACTION.EDIT,
      status: STATUS.POSTING,
      final_text: t,
      is_edited: 1,
      created_by: viewer.userId,
      approved_by: viewer.userId,
      approved_at: now,
      claim_token: randomHex(16),
      claimed_at: now,
    };
    // The one-open-row key makes a second click fail here.
    const id = await this.repo.insertReply(row);
    if (!id) throw new ConflictError("This reply is already being changed. Reload.");
    return this.send(api, name, { ...row, reply_id: id }, loc, () => (t === null ? api.deleteReply(name) : api.putReply(name, t)));
  }

  // ---------------------------------------------------------------- reads

  async status(viewer) {
    const cfg = this.config();
    const c = (await this.repo.getConnection()) || {};
    const out = {
      code: 200,
      connection: c.status || "NOT_CONNECTED",
      configured: cfg.missing.length === 0,
      post_enabled: cfg.postEnabled,
      sync_enabled: cfg.syncEnabled,
      sync_running: Boolean(this.running),
      ai_configured: this.drafter.isConfigured(),
      can_reply: viewer.canReply,
      can_manage: viewer.canManage,
      max_reply_bytes: LIMITS.REPLY_MAX_BYTES,
    };
    if (viewer.canManage) {
      out.missing = cfg.missing;
      out.account_title = c.account_title || null;
      out.connected_at = c.connected_at || null;
      out.last_error = c.last_error || null;
      out.locations = (await this.repo.listLocations({ activeOnly: true })).map((l) => ({
        location_id: l.location_id, title: l.title, store_code: l.store_code, outlet_id: l.outlet_id,
      }));
      out.outlets = (await this.repo.listOutlets()).map((o) => ({
        outlet_id: o.outlet_id, outlet_name: o.outlet_name, outlet_nickname: o.outlet_nickname,
      }));
    }
    return out;
  }

  async summary(viewer) {
    const rows = await this.repo.summary(viewer.outletIds);
    return {
      code: 200,
      outlets: rows.map((r) => ({
        location_id: r.location_id,
        outlet_id: r.outlet_id,
        code: r.outlet_nickname || r.store_code,
        name: r.outlet_name || r.title,
        average_rating: r.average_rating === null ? null : Number(r.average_rating),
        total_review_count: r.total_review_count,
        unanswered: Number(r.unanswered),
        last_sync_at: r.last_sync_at,
        sync_failed: Boolean(r.last_sync_error),
        ...(viewer.canReply ? { waiting: Number(r.waiting) } : {}),
        ...(viewer.canManage ? { last_sync_error: r.last_sync_error } : {}),
      })),
    };
  }

  async list(viewer, f) {
    if (f.waiting) this.need(viewer.canReply);
    if (f.outlet_id && viewer.outletIds && !viewer.outletIds.includes(f.outlet_id)) {
      throw new ForbiddenError("You can only see your own outlet's reviews", "OUT_OF_BRANCH");
    }
    const day = (v, add) => (v ? new Date(new Date(`${v}T00:00:00+05:30`).getTime() + add * 86400000) : null);
    const { items, count } = await this.repo.list({
      ...f, from: day(f.from_date, 0), to: day(f.to_date, 1), outletIds: viewer.outletIds,
    });
    return { code: 200, count, items: items.map((r) => this.present(r, viewer)) };
  }

  /** What the page gets. Drafts and attention flags only for people who can reply. */
  present(r, viewer) {
    const out = {
      review_id: r.review_id,
      location_id: r.location_id,
      outlet_id: r.outlet_id,
      outlet: r.store_code ? String(r.store_code).toUpperCase() : r.title,
      reviewer_name: r.reviewer_name,
      star_rating: r.star_rating,
      comment: originalText(r.comment) || null,
      created_at: r.review_created_at,
      edited: Boolean(r.review_updated_at && r.review_created_at && new Date(r.review_updated_at) - new Date(r.review_created_at) > 1000),
      google_url: r.place_id ? `https://search.google.com/local/reviews?placeid=${encodeURIComponent(r.place_id)}` : null,
      google_reply: r.reply_text === null ? null : {
        text: r.reply_text, updated_at: r.reply_updated_at, state: r.reply_state, policy_violation: r.policy_violation,
      },
    };
    if (!viewer.canReply) return out;
    const p = r.reply;
    return {
      ...out,
      can_change_reply: this.isOurs(r),
      reply: p && {
        reply_id: p.reply_id,
        action: p.action,
        status: p.status,
        text: p.final_text !== null ? p.final_text : p.draft_text,
        needs_attention: Boolean(Number(p.needs_attention)),
        is_edited: Boolean(Number(p.is_edited)),
        skip_reason: p.skip_reason,
        failure_reason: p.failure_reason,
      },
    };
  }
}

module.exports = (repo, deps) => new GoogleReviewsUsecase(repo, deps);
module.exports.GoogleReviewsUsecase = GoogleReviewsUsecase;
module.exports.CONNECT_ERROR = CONNECT_ERROR;
