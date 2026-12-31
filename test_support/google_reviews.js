/**
 * Google Reviews test kit: a fake Google, a fake Claude, an in-memory
 * repository, and the scenarios. usecase/google_reviews.test.js runs the
 * scenarios on the in-memory repository, repository/google_reviews.mysql.test.js
 * runs the SAME ones on a real MySQL. Nothing here touches the network.
 */
const assert = require("node:assert");
const createUsecase = require("../usecase/google_reviews");
const { GoogleError, authUrl } = require("../services/google_business_client");
const { createDrafter } = require("../services/google_review_drafter");
const { encrypt } = require("../services/google_reviews_crypto");

const KEY = "ab".repeat(32);
const ENV = Object.freeze({
  GOOGLE_REVIEWS_CLIENT_ID: "client-id",
  GOOGLE_REVIEWS_CLIENT_SECRET: "SECRET-client",
  GOOGLE_REVIEWS_TOKEN_KEY: KEY,
  GOOGLE_REVIEWS_POST_ENABLED: "true",
});
const OUTLETS = [
  { outlet_id: 2, outlet_name: "Warehouse", outlet_nickname: "Dnwh", is_active: 1 },
  { outlet_id: 3, outlet_name: "Kathirkamam", outlet_nickname: "DN2", is_active: 1 },
  { outlet_id: 4, outlet_name: "Vallalar Salai", outlet_nickname: "DN1", is_active: 1 },
  { outlet_id: 5, outlet_name: "Moolakulam", outlet_nickname: "DN3", is_active: 1 },
  { outlet_id: 6, outlet_name: "Muthialpet", outlet_nickname: "DN4", is_active: 1 },
  { outlet_id: 9, outlet_name: "ECR", outlet_nickname: "DN5", is_active: 1 },
];
const DAY = 86400000;
const START = new Date("2026-12-23T06:00:00Z");

const ADMIN = { userId: 1, employeeId: 11, canReply: true, canManage: true, outletIds: null };
const HEAD_OFFICE = { userId: 7, employeeId: 70, canReply: true, canManage: false, outletIds: null };
const STORE_DN2 = { userId: 8, employeeId: 80, canReply: false, canManage: false, outletIds: [3] };

function fakeGoogle() {
  const g = {
    refreshToken: "SECRET-refresh",
    listings: [
      ...[1, 2, 3, 4, 5].map((n) => ({ name: `locations/${n}`, title: `Daily Needs ${n}`, storeCode: `Dn${n}`, metadata: { placeId: `place${n}` } })),
      { name: "locations/99", title: "DailyNeeds Warehouse", metadata: {} },
    ],
    accounts: [{ name: "accounts/10", accountName: "Vinodh Kumar" }, { name: "accounts/20", accountName: "DailyNeeds" }],
    reviews: new Map(), // location -> [review]
    pageSize: 2,
    totals: {},
    writes: [], // every PUT and DELETE that reached Google
    fail: {}, // name -> function called first; may throw
    calls: { listReviews: [], getReview: 0 },
    authUrl,
    add(loc, id, o = {}) {
      const list = g.reviews.get(loc) || [];
      const r = {
        name: `accounts/20/${loc}/reviews/${id}`, reviewId: id, reviewer: { displayName: "Revathy", profilePhotoUrl: "https://photo" },
        starRating: "ONE", comment: "Worm in the packet", createTime: "2026-12-20T05:00:00Z", updateTime: "2026-12-20T05:00:00.123456Z", ...o,
      };
      list.push(r);
      g.reviews.set(loc, list);
      return r;
    },
    find: (name) => [...g.reviews.values()].flat().find((r) => r.name === name),
    remove: (name) => g.reviews.forEach((l, k) => g.reviews.set(k, l.filter((r) => r.name !== name))),
    async exchangeCode({ code }) {
      g.exchanged = code;
      if (g.fail.exchangeCode) g.fail.exchangeCode();
      return { refreshToken: g.refreshToken };
    },
    session({ refreshToken }) {
      const hook = (n, ...a) => { if (g.fail[n]) g.fail[n](...a); };
      assert.strictEqual(refreshToken, "SECRET-refresh");
      return {
        async listAccounts() { hook("listAccounts"); return g.accounts; },
        async listLocations(a) { hook("listLocations"); return a === "accounts/20" ? g.listings : []; },
        async listReviews(a, loc, token) {
          g.calls.listReviews.push([loc, token]);
          hook("listReviews", loc, token);
          const list = [...(g.reviews.get(loc) || [])].sort((x, y) => (x.updateTime < y.updateTime ? 1 : -1));
          const at = Number(token || 0);
          const next = at + g.pageSize < list.length ? String(at + g.pageSize) : undefined;
          if (!list.length) return {};
          return {
            reviews: list.slice(at, at + g.pageSize).map((r) => ({ ...r })), averageRating: 4.3,
            totalReviewCount: g.totals[loc] || list.length, nextPageToken: next,
          };
        },
        async getReview(name) {
          g.calls.getReview += 1;
          hook("getReview", name);
          const r = g.find(name);
          if (!r) throw new GoogleError("Google answered 404", { status: 404, code: "NOT_FOUND" });
          return { ...r };
        },
        async putReply(name, comment) {
          hook("putReply", name, comment);
          g.accept(name, comment);
          hook("afterPut", name);
        },
        async deleteReply(name) {
          hook("deleteReply", name);
          g.writes.push([name, null]);
          delete g.find(name).reviewReply;
          hook("afterDelete", name);
        },
      };
    },
    accept(name, comment) {
      g.writes.push([name, comment]);
      g.find(name).reviewReply = { comment, updateTime: "2026-12-23T06:00:00Z", reviewReplyState: "PENDING" };
    },
  };
  return g;
}
const timeout = () => { throw new GoogleError("Google did not answer in time", { code: "TIMEOUT", uncertain: true }); };

/** A fake Claude at the HTTP-client level, so the real prompt and checks run. */
function fakeClaude() {
  const c = {
    calls: [],
    out: { reply: "Dear Revathy, we're sorry about this. Please call us on 74022 99999.", language: "en", needs_attention: false },
    messages: {
      async create(body) {
        c.calls.push(body);
        if (c.error) throw c.error;
        return {
          model: "claude-test", stop_reason: "end_turn", usage: { input_tokens: 900, output_tokens: 60 },
          content: [{ type: "text", text: typeof c.out === "string" ? c.out : JSON.stringify(c.out) }],
        };
      },
    },
  };
  return c;
}

/** In-memory repository with the contract of repository/google_reviews.js. */
function memoryRepo() {
  const conn = { status: null, first_connected_at: null, connected_at: null, oauth_state_hash: null };
  const locations = [];
  const reviews = [];
  const replies = [];
  const aiCalls = [];
  let ids = 0;
  const copy = (r) => (r ? { ...r } : null);
  const reply = (id) => replies.find((p) => p.reply_id === id);
  const isOpen = (p) => ["DRAFT", "POSTING"].includes(p.status) || (p.status === "FAILED" && p.action === "REPLY");
  const textOf = (p) => (p.final_text !== null ? p.final_text : p.draft_text);
  const editable = (p) => ["DRAFT", "FAILED"].includes(p.status);
  const unchanged = (seen) => {
    const p = reply(seen.reply_id);
    return p && p.status === seen.status && textOf(p) === textOf(seen) ? p : null;
  };
  const held = (id, token) => { const p = reply(id); return p && p.claim_token === token && p.status === "POSTING" ? p : null; };
  const set = (p, v) => { if (!p) return false; Object.assign(p, v); return true; };
  const latest = (rid) => replies.filter((p) => p.review_id === rid && !(p.status === "FAILED" && p.action !== "REPLY")).pop() || null;
  const isWaiting = (r) => { const p = latest(r.review_id); return Boolean(r.reply_text === null && p && p.action === "REPLY" && ["DRAFT", "FAILED", "STALE", "POSTING"].includes(p.status)); };
  const loc = (id) => locations.find((l) => l.location_id === id);
  const repo = {
    all: async () => ({ conn, locations, reviews, replies, aiCalls }),
    async getConnection() { return copy(conn); },
    async saveState({ hash, userId, expires }) { Object.assign(conn, { oauth_state_hash: hash, oauth_state_user_id: userId, oauth_state_expires: expires }); },
    async consumeState(hash, now) {
      if (conn.oauth_state_hash !== hash || !(conn.oauth_state_expires > now)) return null;
      conn.oauth_state_hash = null;
      return conn.oauth_state_user_id;
    },
    async saveConnection(c) {
      Object.assign(conn, {
        account_name: c.account_name, account_title: c.account_title, refresh_token_enc: c.enc, refresh_token_iv: c.iv, refresh_token_tag: c.tag,
        status: "CONNECTED", last_error: null, connected_by: c.userId, connected_at: c.now, first_connected_at: conn.first_connected_at || c.now,
      });
    },
    async markBroken(reason) { if (conn.status === "CONNECTED") Object.assign(conn, { status: "BROKEN", last_error: reason }); },
    async listOutlets() { return OUTLETS.map(copy); },
    async listLocations({ activeOnly } = {}) { return locations.filter((l) => !activeOnly || l.is_active).map(copy); },
    async upsertLocation(l) {
      const old = locations.find((x) => x.location_name === l.location_name);
      if (old) Object.assign(old, l, { is_active: 1 });
      else locations.push({ location_id: ++ids, outlet_id: null, outlet_set_by: null, last_full_sync_at: null, last_sync_at: null, last_sync_error: null, average_rating: null, total_review_count: null, is_active: 1, ...l });
    },
    async deactivateLocationsExcept(names) { locations.forEach((l) => { if (!names.includes(l.location_name)) l.is_active = 0; }); },
    async autoSetOutlet(id, outletId) {
      const l = loc(id);
      if (l.outlet_id !== null || l.outlet_set_by !== null || locations.some((x) => x.outlet_id === outletId)) return false;
      l.outlet_id = outletId;
      return true;
    },
    async setOutlet(id, outletId, userId) { Object.assign(loc(id), { outlet_id: outletId, outlet_set_by: userId }); },
    async saveLocationTotals(id, t) { Object.assign(loc(id), t); },
    async saveSyncOk(id, at, full) { Object.assign(loc(id), { last_sync_at: at, last_sync_error: null }, full ? { last_full_sync_at: at } : {}); },
    async saveSyncError(id, m) { loc(id).last_sync_error = m; },
    async getReviews(list) { return new Map(reviews.filter((r) => list.includes(r.review_id)).map((r) => [r.review_id, copy(r)])); },
    async upsertReview(r) { const old = reviews.find((x) => x.review_id === r.review_id); if (old) Object.assign(old, r); else reviews.push({ ...r }); },
    async deleteReview(id) { const i = reviews.findIndex((r) => r.review_id === id); if (i >= 0) reviews.splice(i, 1); },
    _drop(fn) { const n = reviews.length; for (let i = n - 1; i >= 0; i--) if (fn(reviews[i])) reviews.splice(i, 1); return n - reviews.length; },
    async deleteNotSeenSince(id, at) { return repo._drop((r) => r.location_id === id && r.fetched_at < at); },
    async purgeOlderThan(at) { return repo._drop((r) => r.fetched_at < at); },
    async listForAutoDraft(since, limit) {
      return reviews.filter((r) => r.review_created_at > since && r.reply_text === null && !replies.some((p) => p.review_id === r.review_id)).slice(0, limit).map(copy);
    },
    async list(f) {
      const attention = (r) => Number((latest(r.review_id) || {}).needs_attention || 0);
      let rows = reviews.filter((r) => {
        const l = loc(r.location_id);
        return l.is_active && (!f.outletIds || f.outletIds.includes(l.outlet_id)) && (!f.location_id || r.location_id === f.location_id) &&
          (!f.outlet_id || l.outlet_id === f.outlet_id) && (!f.stars || r.star_rating === f.stars) &&
          (!f.replied || (f.replied === "yes") === (r.reply_text !== null)) && (!f.from || r.review_created_at >= f.from) &&
          (!f.to || r.review_created_at < f.to) && (!f.search || `${r.comment}${r.reviewer_name}`.toLowerCase().includes(f.search.toLowerCase())) &&
          (!f.review_id || r.review_id === f.review_id) && (!f.waiting || isWaiting(r));
      });
      const low = (r) => (r.star_rating && r.star_rating <= 2 ? 1 : 0);
      rows.sort((a, b) => (f.waiting ? attention(b) - attention(a) || low(b) - low(a) : 0) || b.review_created_at - a.review_created_at);
      const count = rows.length;
      rows = rows.slice(f.offset || 0, (f.offset || 0) + (f.limit || 20));
      return { count, items: rows.map((r) => { const l = loc(r.location_id); return { ...r, outlet_id: l.outlet_id, store_code: l.store_code, place_id: l.place_id, title: l.title, reply: copy(latest(r.review_id)) }; }) };
    },
    async getReviewWithReply(id, outletIds) { return (await repo.list({ review_id: id, outletIds })).items[0] || null; },
    async summary(outletIds) {
      return locations.filter((l) => l.is_active && (!outletIds || outletIds.includes(l.outlet_id))).map((l) => {
        const own = reviews.filter((r) => r.location_id === l.location_id);
        return { ...l, outlet_name: null, outlet_nickname: null, unanswered: own.filter((r) => r.reply_text === null).length, waiting: own.filter(isWaiting).length };
      });
    },
    async getReply(id) { return copy(reply(id)); },
    async getOpenReplies(list) { return replies.filter((p) => list.includes(p.review_id) && isOpen(p) && p.status !== "POSTING").map(copy); },
    async insertReply(p) {
      const row = { action: "REPLY", status: "DRAFT", draft_text: null, final_text: null, claim_token: null, skip_reason: null, failure_code: null, failure_reason: null, posted_at: null, approved_by: null, claimed_at: null, ...p };
      if (isOpen(row) && replies.some((x) => x.review_id === p.review_id && isOpen(x))) return null;
      row.reply_id = ++ids;
      replies.push(row);
      return row.reply_id;
    },
    async redraft(seen, d) { const p = unchanged(seen); return p && editable(p) ? set(p, { ...d, status: "DRAFT", approved_by: null, failure_code: null, failure_reason: null }) : false; },
    async editDraft(seen, text) { const p = unchanged(seen); return p && editable(p) ? set(p, { final_text: text, is_edited: 1 }) : false; },
    async claim(seen, { text, token, userId, now }) {
      const p = unchanged({ ...seen, final_text: text });
      return p && editable(p) && p.action === "REPLY"
        ? set(p, { status: "POSTING", final_text: text, claim_token: token, claimed_at: now, approved_by: userId, approved_at: now, failure_code: null, failure_reason: null }) : false;
    },
    async finishPosted(id, token, now) { return set(held(id, token), { status: "POSTED", posted_at: now, claim_token: null, failure_code: null, failure_reason: null }); },
    async finishFailed(id, token, { code, reason }) { return set(held(id, token), { status: "FAILED", claim_token: null, failure_code: code, failure_reason: reason }); },
    async finishSkipped(id, token, reason) { return set(held(id, token), { status: "SKIPPED", claim_token: null, skip_reason: reason }); },
    async noteUnconfirmed(id, token) { set(held(id, token), { failure_code: "UNCONFIRMED" }); },
    async listStalePosting(before) { return replies.filter((p) => p.status === "POSTING" && p.claimed_at < before).map(copy); },
    async skip(seen, reason) { const p = reply(seen.reply_id); return p.status === seen.status ? set(p, { status: "SKIPPED", skip_reason: reason }) : false; },
    async markStale(seen) { const p = reply(seen.reply_id); return p.status === seen.status && editable(p) ? set(p, { status: "STALE" }) : false; },
    async failedWasPosted(id, now) { const p = reply(id); return p.status === "FAILED" ? set(p, { status: "POSTED", posted_at: now, failure_code: null, failure_reason: null }) : false; },
    async skipOrphanDrafts(id, reason) {
      replies.forEach((p) => { if (p.location_id === id && p.action === "REPLY" && editable(p) && !reviews.some((r) => r.review_id === p.review_id)) Object.assign(p, { status: "SKIPPED", skip_reason: reason }); });
    },
    async insertAiCall(c) { aiCalls.push({ id: ++ids, purpose: "google_review_reply", ...c }); return ids; },
  };
  return repo;
}

/** A connected, synced module. `t` is the clock; move it with h.advance(ms). */
async function harness(repo, { env = {}, connect = true } = {}) {
  const google = fakeGoogle();
  const claude = fakeClaude();
  let t = START.getTime();
  const h = {
    repo, google, claude,
    advance: (ms) => { t += ms; },
    now: () => new Date(t),
    env: { ...ENV, ...env },
    async replies() { return (await repo.all()).replies.map((p) => ({ ...p })); },
    async reviews() { return (await repo.all()).reviews; },
    async draftOf(reviewId) { return (await h.replies()).filter((p) => p.review_id === reviewId).pop(); },
    async connect() {
      await repo.saveConnection({ account_name: "accounts/20", account_title: "DailyNeeds", ...encrypt("SECRET-refresh", Buffer.from(KEY, "hex")), userId: 1, now: h.now() });
      await h.uc.saveListings(google.listings);
    },
    /** One review at DN2 with a draft waiting. */
    async drafted(id = "R1", o = {}) {
      google.add("locations/2", id, o);
      await h.uc.sync({ full: true });
      await h.uc.draft(HEAD_OFFICE, id);
      return h.draftOf(id);
    },
  };
  h.uc = createUsecase(repo, {
    google, env: h.env, now: h.now, sleep: async () => {},
    drafter: createDrafter({ client: claude, isConfigured: () => true }),
  });
  if (connect) await h.connect();
  return h;
}

const refused = (name, re) => (err) => {
  assert.strictEqual(err.name, name, `${err.name}: ${err.message}`);
  if (re) assert.match(err.message, re);
  return true;
};
const textOf = (p) => (p.final_text !== null ? p.final_text : p.draft_text);

/** [title, async (makeRepo) => {}] - makeRepo returns a clean repository. */
const scenarios = [
  ["nothing is posted by a sync, a draft or an edit; approval posts the exact text once", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    await h.uc.edit(HEAD_OFFICE, d.reply_id, "மன்னிக்கவும் 🙏 call us");
    await h.uc.sync({ full: true });
    await h.uc.recoverPosting();
    assert.strictEqual(h.google.writes.length, 0);
    const out = await h.uc.approve(HEAD_OFFICE, d.reply_id, "மன்னிக்கவும் 🙏 call us");
    assert.strictEqual(out.status, "POSTED");
    assert.deepStrictEqual(h.google.writes, [["accounts/20/locations/2/reviews/R1", "மன்னிக்கவும் 🙏 call us"]]);
    const p = await h.draftOf("R1");
    assert.deepStrictEqual([p.status, p.approved_by, Number(p.is_edited), p.claim_token], ["POSTED", 7, 1, null]);
    assert.ok(p.approved_at && p.posted_at);
    // shown at once, with Google's state
    const { items } = await h.uc.list(HEAD_OFFICE, {});
    assert.strictEqual(items[0].google_reply.text, "மன்னிக்கவும் 🙏 call us");
    assert.strictEqual(items[0].google_reply.state, "PENDING");
    assert.strictEqual(items[0].can_change_reply, true);
  }],
  ["posting switched off posts nothing, and changes nothing", async (mk) => {
    for (const v of [undefined, "", "false", "1", "yes"]) {
      const h = await harness(await mk(), { env: { GOOGLE_REVIEWS_POST_ENABLED: v } });
      const d = await h.drafted();
      await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)), refused("BusinessRuleError", /switched off/));
      await assert.rejects(h.uc.changePosted(HEAD_OFFICE, "R1", null), refused("BusinessRuleError", /switched off/));
      assert.strictEqual(h.google.writes.length, 0);
      assert.strictEqual((await h.draftOf("R1")).status, "DRAFT");
    }
  }],
  ["two approvals at the same time post once", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    const both = await Promise.allSettled([1, 2, 3].map(() => h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d))));
    assert.strictEqual(both.filter((r) => r.status === "fulfilled").length, 1);
    assert.strictEqual(h.google.writes.length, 1);
    await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)), refused("ConflictError", /already posted/));
    assert.strictEqual(h.google.writes.length, 1);
  }],
  ["the text must be the text that was shown", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    await h.uc.edit(HEAD_OFFICE, d.reply_id, "A different reply");
    await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)), refused("ConflictError", /changed since/));
    assert.strictEqual(h.google.writes.length, 0);
  }],
  ["timeout, but Google took it: posted, once, never sent again", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    h.google.fail.afterPut = timeout;
    const out = await h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d));
    assert.strictEqual(out.status, "POSTED");
    assert.strictEqual((await h.draftOf("R1")).status, "POSTED");
    assert.strictEqual(h.google.writes.length, 1);
  }],
  ["timeout and the reply lands a moment later: Google is asked again before saying failed", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    h.google.fail.putReply = timeout;
    let reads = 0;
    h.google.fail.getReview = (name) => { if (++reads === 3) h.google.accept(name, textOf(d)); };
    const out = await h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d));
    assert.strictEqual(out.status, "POSTED");
    assert.strictEqual(h.google.writes.length, 1);
  }],
  ["timeout and Google says it is not there: failed, and can be approved again", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    h.google.fail.putReply = timeout;
    const before = h.google.calls.getReview;
    await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)), refused("BusinessRuleError", /not on Google/));
    assert.ok(h.google.calls.getReview > before + 1, "Google was checked before saying failed");
    assert.strictEqual((await h.draftOf("R1")).status, "FAILED");
    h.google.fail = {};
    assert.strictEqual((await h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d))).status, "POSTED");
    assert.strictEqual(h.google.writes.length, 1);
  }],
  ["timeout and Google cannot be asked: NOT shown as failed; the recovery job settles it without sending", async (mk) => {
    for (const landed of [true, false]) {
      const h = await harness(await mk());
      const d = await h.drafted();
      let down = false;
      h.google.fail.putReply = () => { down = true; if (!landed) timeout(); };
      h.google.fail.afterPut = timeout;
      h.google.fail.getReview = () => { if (down) timeout(); };
      const out = await h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d));
      assert.strictEqual(out.status, "POSTING");
      assert.match(out.msg, /not confirmed/);
      assert.strictEqual((await h.draftOf("R1")).status, "POSTING");
      await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)), refused("ConflictError", /being posted/));
      await assert.rejects(h.uc.draft(HEAD_OFFICE, "R1"), refused("ConflictError"));
      const writes = h.google.writes.length;
      h.google.fail = {};
      await h.uc.recoverPosting(); // too soon: the request may still be running
      assert.strictEqual((await h.draftOf("R1")).status, "POSTING");
      h.advance(6 * 60000);
      await h.uc.recoverPosting();
      assert.strictEqual((await h.draftOf("R1")).status, landed ? "POSTED" : "FAILED");
      assert.strictEqual(h.google.writes.length, writes);
    }
  }],
  ["a FAILED reply that Google shows later becomes posted at the next sync", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    h.google.fail.putReply = timeout;
    await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)));
    h.google.accept("accounts/20/locations/2/reviews/R1", textOf(d));
    await h.uc.sync();
    assert.strictEqual((await h.draftOf("R1")).status, "POSTED");
  }],
  ["a refusal by Google fails at once with the reason", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    h.google.fail.putReply = () => { throw new GoogleError("Google answered 403 (PERMISSION_DENIED)", { status: 403, code: "PERMISSION_DENIED" }); };
    await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)), refused("BusinessRuleError", /PERMISSION_DENIED/));
    const p = await h.draftOf("R1");
    assert.deepStrictEqual([p.status, p.failure_code], ["FAILED", "PERMISSION_DENIED"]);
  }],
  ["a review edited after drafting cannot be approved until it is redrafted", async (mk) => {
    const h = await harness(await mk());
    // (a) noticed at approval
    const d = await h.drafted();
    Object.assign(h.google.find("accounts/20/locations/2/reviews/R1"), { comment: "Edited", updateTime: "2026-12-23T05:00:00Z" });
    await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)), refused("ConflictError", /edited/));
    assert.strictEqual((await h.draftOf("R1")).status, "STALE");
    await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)), refused("ConflictError", /Redraft/));
    assert.strictEqual((await h.uc.list(HEAD_OFFICE, { waiting: true })).count, 1, "still in the waiting tab");
    await h.uc.draft(HEAD_OFFICE, "R1");
    // (b) noticed by a sync
    h.google.find("accounts/20/locations/2/reviews/R1").updateTime = "2026-12-23T05:30:00Z";
    await h.uc.sync();
    assert.strictEqual((await h.draftOf("R1")).status, "STALE");
    await h.uc.draft(HEAD_OFFICE, "R1");
    const again = await h.draftOf("R1");
    assert.strictEqual((await h.uc.approve(HEAD_OFFICE, again.reply_id, textOf(again))).status, "POSTED");
    assert.strictEqual(h.google.writes.length, 1);
  }],
  ["a review already answered on Google is never overwritten, drafted or changed", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    h.google.find("accounts/20/locations/2/reviews/R1").reviewReply = { comment: "Other tool", updateTime: "2026-12-23T05:00:00Z" };
    await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)), refused("ConflictError", /already has a reply/));
    let p = await h.draftOf("R1");
    assert.deepStrictEqual([p.status, p.skip_reason], ["SKIPPED", "Already replied on Google"]);
    await assert.rejects(h.uc.draft(HEAD_OFFICE, "R1"), refused("ConflictError"));
    await assert.rejects(h.uc.draft(HEAD_OFFICE, "R1", { text: "mine" }), refused("ConflictError"));
    await assert.rejects(h.uc.changePosted(HEAD_OFFICE, "R1", "mine"), refused("BusinessRuleError", /posted from this page/));
    await assert.rejects(h.uc.changePosted(HEAD_OFFICE, "R1", null), refused("BusinessRuleError", /posted from this page/));
    // the same, found by a sync
    await h.drafted("R2");
    h.google.find("accounts/20/locations/2/reviews/R2").reviewReply = { comment: "Other tool", updateTime: "2026-12-23T05:00:00Z" };
    await h.uc.sync();
    p = await h.draftOf("R2");
    assert.deepStrictEqual([p.status, p.skip_reason], ["SKIPPED", "Already replied on Google"]);
    assert.strictEqual(h.google.writes.length, 0);
  }],
  ["a posted reply can be edited and deleted, each logged; not if it was changed on Google since", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    await h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d));
    await h.uc.changePosted(ADMIN, "R1", "Second version");
    h.google.fail.putReply = timeout;
    await assert.rejects(h.uc.changePosted(ADMIN, "R1", "Third version"), refused("BusinessRuleError", /not on Google/));
    h.google.fail = { afterDelete: timeout };
    assert.strictEqual((await h.uc.changePosted(ADMIN, "R1", null)).status, "POSTED");
    assert.deepStrictEqual((await h.replies()).map((p) => [p.action, p.status, p.final_text]), [
      ["REPLY", "POSTED", textOf(d)], ["EDIT", "POSTED", "Second version"], ["EDIT", "FAILED", "Third version"], ["DELETE", "POSTED", null],
    ]);
    h.google.fail = {};
    await h.uc.draft(HEAD_OFFICE, "R1", { text: "Again" });
    const again = await h.draftOf("R1");
    await h.uc.approve(HEAD_OFFICE, again.reply_id, "Again");
    h.google.find("accounts/20/locations/2/reviews/R1").reviewReply.comment = "Changed on Google";
    const writes = h.google.writes.length;
    await assert.rejects(h.uc.changePosted(HEAD_OFFICE, "R1", "x"), refused("BusinessRuleError", /posted from this page/));
    assert.strictEqual(h.google.writes.length, writes);
  }],
  ["a view-only person sees their own outlet only, whatever they ask for, and no drafts", async (mk) => {
    const h = await harness(await mk());
    h.google.add("locations/1", "OTHER");
    await h.drafted("OWN");
    await h.uc.draft(HEAD_OFFICE, "OTHER");
    const mine = await h.uc.list(STORE_DN2, {});
    assert.deepStrictEqual([mine.count, mine.items.map((i) => i.review_id)], [1, ["OWN"]]);
    for (const k of ["reply", "can_change_reply"]) assert.ok(!(k in mine.items[0]), k);
    assert.deepStrictEqual((await h.uc.summary(STORE_DN2)).outlets.map((o) => [o.outlet_id, "waiting" in o]), [[3, false]]);
    await assert.rejects(h.uc.list(STORE_DN2, { outlet_id: 4 }), refused("ForbiddenError"));
    const { locations } = await h.repo.all();
    const other = locations.find((l) => l.location_name === "locations/1").location_id;
    assert.strictEqual((await h.uc.list(STORE_DN2, { location_id: other })).count, 0);
    await assert.rejects(h.uc.list(STORE_DN2, { waiting: true }), refused("ForbiddenError"));
    const d = await h.draftOf("OWN");
    for (const act of [
      () => h.uc.draft(STORE_DN2, "OWN"), () => h.uc.edit(STORE_DN2, d.reply_id, "x"), () => h.uc.skipReply(STORE_DN2, d.reply_id),
      () => h.uc.approve(STORE_DN2, d.reply_id, textOf(d)), () => h.uc.changePosted(STORE_DN2, "OWN", null),
      () => h.uc.syncNow(STORE_DN2), () => h.uc.startConnect(STORE_DN2), () => h.uc.setLocationOutlet(STORE_DN2, 1, 3),
    ]) await assert.rejects(act(), refused("ForbiddenError"));
    assert.strictEqual((await h.uc.list(HEAD_OFFICE, {})).count, 2);
    const s = await h.uc.status(STORE_DN2);
    for (const k of ["missing", "last_error", "locations", "account_title"]) assert.ok(!(k in s), k);
  }],
  ["outlets are matched by nickname; the warehouse is ignored; a person's choice stays", async (mk) => {
    const h = await harness(await mk());
    const by = async () => Object.fromEntries((await h.repo.all()).locations.map((l) => [l.location_name, l.outlet_id]));
    assert.deepStrictEqual(await by(), { "locations/1": 4, "locations/2": 3, "locations/3": 5, "locations/4": 6, "locations/5": 9 });
    const id = (await h.repo.all()).locations[0].location_id;
    await assert.rejects(h.uc.setLocationOutlet(ADMIN, id, 3), refused("BusinessRuleError", /already matched/));
    await assert.rejects(h.uc.setLocationOutlet(ADMIN, id, 555), refused("BusinessRuleError"));
    await h.uc.setLocationOutlet(ADMIN, id, null);
    await h.uc.sync({ full: true });
    assert.strictEqual((await by())["locations/1"], null, "not matched again behind the person's back");
  }],
  ["incremental sync stops at the first page without changes; a full read goes to the end", async (mk) => {
    const h = await harness(await mk());
    for (let i = 1; i <= 7; i++) h.google.add("locations/1", `A${i}`, { updateTime: `2026-12-1${i}T00:00:00Z` });
    await h.uc.sync(); // first ever: complete
    assert.strictEqual((await h.reviews()).length, 7);
    h.google.calls.listReviews = [];
    h.google.add("locations/1", "A8", { updateTime: "2026-12-20T00:00:00Z" });
    await h.uc.sync();
    assert.strictEqual(h.google.calls.listReviews.filter(([l]) => l === "locations/1").length, 2);
    assert.strictEqual((await h.reviews()).length, 8);
    h.advance(27 * 3600000); // the nightly read was missed
    h.google.calls.listReviews = [];
    await h.uc.sync();
    assert.strictEqual(h.google.calls.listReviews.filter(([l]) => l === "locations/1").length, 4);
  }],
  ["a failed page removes nothing and does not stop the other outlets; a complete read removes", async (mk) => {
    const h = await harness(await mk());
    for (let i = 1; i <= 5; i++) h.google.add("locations/1", `A${i}`, { updateTime: `2026-12-1${i}T00:00:00Z` });
    await h.drafted("B1");
    h.google.remove("accounts/20/locations/1/reviews/A1");
    h.google.remove("accounts/20/locations/2/reviews/B1");
    h.google.add("locations/2", "B2");
    h.advance(60000);
    h.google.fail.listReviews = (loc, token) => { if (loc === "locations/1" && token) throw new GoogleError("Google answered 500", { status: 500, uncertain: true }); };
    await h.uc.sync({ full: true });
    let ids = (await h.reviews()).map((r) => r.review_id).sort();
    assert.deepStrictEqual(ids, ["A1", "A2", "A3", "A4", "A5", "B2"], "outlet 1 kept, outlet 2 done");
    const l1 = (await h.repo.all()).locations[0];
    assert.match(l1.last_sync_error, /500/);
    assert.deepStrictEqual([(await h.draftOf("B1")).status, (await h.draftOf("B1")).skip_reason], ["SKIPPED", "Review deleted on Google"]);
    // Google says there are more reviews than it returned: not proof either
    h.google.fail = {};
    h.google.totals["locations/1"] = 5;
    h.advance(60000);
    await h.uc.sync({ full: true });
    assert.ok((await h.reviews()).some((r) => r.review_id === "A1"));
    delete h.google.totals["locations/1"];
    h.advance(60000);
    await h.uc.sync({ full: true });
    ids = (await h.reviews()).map((r) => r.review_id).sort();
    assert.deepStrictEqual(ids, ["A2", "A3", "A4", "A5", "B2"]);
    // an empty answer is not proof that every review was deleted
    h.google.reviews.set("locations/1", []);
    h.advance(60000);
    await h.uc.sync({ full: true });
    assert.strictEqual((await h.reviews()).length, 5);
  }],
  ["cached reviews are deleted at the age limit even when Google is disconnected; the reply log stays", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    await h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d));
    await h.repo.markBroken("x");
    h.advance(24 * DAY);
    await h.uc.purge();
    assert.strictEqual((await h.reviews()).length, 1);
    h.advance(1.1 * DAY);
    await h.uc.purge();
    assert.strictEqual((await h.reviews()).length, 0);
    assert.strictEqual((await h.draftOf("R1")).final_text, textOf(d));
  }],
  ["invalid_grant marks the connection broken and stops", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    const grant = () => { throw new GoogleError("Google answered 400 (invalid_grant)", { status: 400, code: "invalid_grant" }); };
    h.google.fail = { listReviews: grant, listLocations: grant };
    h.google.calls.listReviews = [];
    await h.uc.sync();
    assert.strictEqual(h.google.calls.listReviews.length, 1, "stopped at once");
    assert.strictEqual((await h.uc.status(ADMIN)).connection, "BROKEN");
    await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)), refused("BusinessRuleError", /Reconnect Google/));
    await assert.rejects(h.uc.syncNow(ADMIN), refused("BusinessRuleError", /Reconnect Google/));
    assert.strictEqual(h.google.writes.length, 0);
  }],
  ["sign-in: state is single use, expires, and only the right login connects", async (mk) => {
    const h = await harness(await mk(), { connect: false });
    const start = async () => new URL((await h.uc.startConnect(ADMIN)).url).searchParams;
    const q = await start();
    assert.deepStrictEqual(["access_type", "prompt", "redirect_uri"].map((k) => q.get(k)), ["offline", "consent", "https://api.dnds.co.in/google-reviews/oauth/callback"]);
    const state = q.get("state");
    assert.ok(!JSON.stringify((await h.repo.all()).conn).includes(state), "stored hashed");
    const go = (s, code = "SECRET-code") => h.uc.finishConnect({ code, state: s });
    assert.match(await go("wrong"), /connect_error=BAD_STATE$/);
    assert.match(await go(""), /BAD_STATE$/);
    assert.strictEqual(h.google.exchanged, undefined);
    assert.match(await go(state), /\?connected=1$/);
    assert.match(await go(state), /BAD_STATE$/, "used");
    let c = (await h.repo.all()).conn;
    assert.deepStrictEqual([c.status, c.account_name, c.connected_by], ["CONNECTED", "accounts/20", 1]);
    assert.ok(!Buffer.from(c.refresh_token_enc).toString("latin1").includes("SECRET"));
    assert.strictEqual((await h.repo.all()).locations.length, 5);
    const first = new Date(c.first_connected_at).getTime();
    // expired
    const s2 = (await start()).get("state");
    h.advance(10 * 60000 + 1000);
    assert.match(await go(s2), /BAD_STATE$/);
    // a login without all five outlets is refused, and the good connection stays
    h.google.listings.splice(2, 1);
    assert.match(await go((await start()).get("state")), /WRONG_ACCOUNT$/);
    c = (await h.repo.all()).conn;
    assert.strictEqual(c.status, "CONNECTED");
    // the person said no
    assert.match(await h.uc.finishConnect({ state: (await start()).get("state"), error: true }), /DENIED$/);
    // reconnecting keeps the first date, so old reviews do not get drafts
    h.google.listings.push({ name: "locations/3", title: "3", storeCode: "Dn3" });
    assert.match(await go((await start()).get("state")), /connected=1$/);
    assert.strictEqual(new Date((await h.repo.all()).conn.first_connected_at).getTime(), first);
  }],
  ["automatic drafts: only new unanswered reviews, once; the AI log holds no review text", async (mk) => {
    const h = await harness(await mk());
    const later = { createTime: "2026-12-23T07:00:00Z", updateTime: "2026-12-23T07:00:00Z" };
    h.google.add("locations/1", "OLD");
    h.google.add("locations/1", "NEW", { ...later, comment: "UNIQUE-REVIEW-WORDS" });
    h.google.add("locations/1", "ANSWERED", { ...later, reviewReply: { comment: "hi" } });
    h.advance(2 * 3600000);
    await h.uc.sync();
    await h.uc.sync();
    assert.deepStrictEqual((await h.replies()).map((p) => [p.review_id, p.status, p.created_by]), [["NEW", "DRAFT", null]]);
    assert.strictEqual(h.claude.calls.length, 1);
    const { aiCalls } = await h.repo.all();
    assert.strictEqual(aiCalls[0].purpose, "google_review_reply");
    assert.ok(!/UNIQUE|Revathy|sorry/.test(JSON.stringify(aiCalls)));
    // a skipped draft does not come back
    await h.uc.skipReply(HEAD_OFFICE, (await h.draftOf("NEW")).reply_id);
    await h.uc.sync();
    assert.strictEqual((await h.replies()).length, 1);
  }],
  ["AI down or AI output unsafe: the review is still there and a person can type", async (mk) => {
    const h = await harness(await mk());
    h.google.add("locations/2", "R1", { createTime: "2026-12-23T07:00:00Z", updateTime: "2026-12-23T07:00:00Z" });
    h.claude.error = new Error("529");
    h.advance(2 * 3600000);
    await h.uc.sync();
    assert.strictEqual((await h.uc.list(HEAD_OFFICE, {})).count, 1);
    await assert.rejects(h.uc.draft(HEAD_OFFICE, "R1"), refused("BusinessRuleError", /type the reply/));
    h.claude.error = null;
    h.claude.out = { reply: "We will refund you. Call 99999 11111", language: "en", needs_attention: false };
    await h.uc.sync();
    const p = await h.draftOf("R1");
    assert.deepStrictEqual([p.status, p.draft_text, Number(p.needs_attention)], ["DRAFT", null, 1]);
    await assert.rejects(h.uc.approve(HEAD_OFFICE, p.reply_id, ""), refused("ConflictError"));
    await h.uc.draft(HEAD_OFFICE, "R1", { text: "Typed by hand" });
    assert.strictEqual((await h.uc.approve(HEAD_OFFICE, p.reply_id, "Typed by hand")).status, "POSTED");
  }],
  ["the 4,096-byte limit counts bytes, not letters", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    const fits = "அ".repeat(1365); // 4,095 bytes
    await assert.rejects(h.uc.edit(HEAD_OFFICE, d.reply_id, `${fits}ab`), refused("BusinessRuleError", /4097 of 4096/));
    await h.uc.edit(HEAD_OFFICE, d.reply_id, `${fits}a`);
    assert.strictEqual((await h.uc.approve(HEAD_OFFICE, d.reply_id, `${fits}a`)).status, "POSTED");
  }],
  ["waiting order: needs attention, then 1 and 2 stars, then newest; filters and emoji search work", async (mk) => {
    const h = await harness(await mk());
    const mkr = (id, starRating, day, comment) => h.google.add("locations/1", id, { starRating, comment, createTime: `2026-12-${day}T20:00:00Z`, updateTime: `2026-12-${day}T20:00:00Z` });
    mkr("five-new", "FIVE", 20, "Super 😍 shop"); mkr("two-old", "TWO", 10, "slow"); mkr("five-worm", "FIVE", 11, "found a worm"); mkr("five-old", "FIVE", 12, "good 100%");
    await h.uc.sync();
    h.claude.out = { reply: "Thank you! 74022 99999", language: "en", needs_attention: false };
    for (const id of ["five-old", "two-old", "five-new", "five-worm"]) await h.uc.draft(HEAD_OFFICE, id);
    const ids = async (f) => (await h.uc.list(HEAD_OFFICE, f)).items.map((i) => i.review_id);
    assert.deepStrictEqual(await ids({ waiting: true }), ["five-worm", "two-old", "five-new", "five-old"]);
    assert.deepStrictEqual(await ids({ search: "😍" }), ["five-new"]);
    assert.deepStrictEqual(await ids({ search: "100%" }), ["five-old"]);
    assert.deepStrictEqual(await ids({ stars: 2 }), ["two-old"]);
    assert.deepStrictEqual(await ids({ replied: "yes" }), []);
    // 20:00 UTC on the 11th is already the 12th in India
    assert.deepStrictEqual(await ids({ from_date: "2026-12-12", to_date: "2026-12-12" }), ["five-worm"]);
    assert.deepStrictEqual(await ids({ limit: 1, offset: 1 }), ["five-old"]);
    const s = (await h.uc.summary(HEAD_OFFICE)).outlets[0];
    assert.deepStrictEqual([s.average_rating, s.total_review_count, s.unanswered, s.waiting], [4.3, 4, 4, 4]);
    assert.strictEqual((await h.uc.list(HEAD_OFFICE, { search: "Super" })).items[0].comment, "Super 😍 shop");
  }],
  ["a deleted review stops the post", async (mk) => {
    const h = await harness(await mk());
    const d = await h.drafted();
    h.google.remove("accounts/20/locations/2/reviews/R1");
    await assert.rejects(h.uc.approve(HEAD_OFFICE, d.reply_id, textOf(d)), refused("ConflictError", /deleted/));
    assert.strictEqual((await h.draftOf("R1")).status, "SKIPPED");
    assert.strictEqual((await h.reviews()).length, 0);
  }],
];

module.exports = { scenarios, harness, memoryRepo, fakeGoogle, fakeClaude, ENV, OUTLETS, ADMIN, HEAD_OFFICE, STORE_DN2, refused, textOf };
