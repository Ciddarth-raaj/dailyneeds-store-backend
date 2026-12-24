/**
 * Instagram & Facebook comments: what can our Meta token really read?
 *
 * READ ONLY. Every call is a GET; nothing is posted, hidden or changed.
 * Prints counts, field names, ids of our own accounts and Meta's error codes.
 * NEVER prints a token, a person's name, comment text or a request address.
 *
 * Self-contained, so it can run from the branch without deploying it. In the
 * backend folder on the server:
 *
 *   git fetch origin feat/social-comments
 *   git show origin/feat/social-comments:scripts/social/check-access.js | node -
 *
 * Reads SOCIAL_META_TOKEN, SOCIAL_FB_PAGE_ID and (optional) SOCIAL_GRAPH_VERSION
 * from .env. It uses no WhatsApp setting.
 */
const DEFAULT_VERSION = "v27.0";
const HOST = "https://graph.facebook.com";
const DAYS = 60;
const POSTS_TO_READ = 15;

const NEEDED = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_read_user_content",
  "pages_manage_engagement",
  "instagram_basic",
  "instagram_manage_comments",
  "business_management",
];

const HINTS = {
  4: "too many calls; wait an hour and run again",
  10: "a permission is missing, or the app may not read this",
  12: "Meta has switched this off",
  17: "too many calls; wait an hour and run again",
  32: "too many calls; wait an hour and run again",
  100: "wrong id, unknown field, or the system user was not given this account",
  190: "the token is wrong, expired or withdrawn",
  200: "a permission is missing, or the system user lacks a right on the Page",
  80001: "too many calls; wait an hour and run again",
  80002: "too many calls; wait an hour and run again",
};

/** Only codes leave this function: Meta's message or axios's error could hold the token. */
function problem(err) {
  const res = err && err.response;
  const e = (res && res.data && res.data.error) || {};
  const out = new Error("Meta call failed");
  out.code = e.code === undefined ? null : Number(e.code);
  out.text = res
    ? `HTTP ${res.status}, error ${e.code === undefined ? "?" : Number(e.code)}` +
      (e.error_subcode ? `/${Number(e.error_subcode)}` : "") +
      (HINTS[e.code] ? ` (${HINTS[e.code]})` : "")
    : err && /ECONNABORTED|ETIMEDOUT/.test(err.code || "")
    ? "Meta did not answer in time"
    : "could not reach Meta";
  return out;
}

async function run({ env, http, print, now = Date.now() }) {
  const token = String(env.SOCIAL_META_TOKEN || "").trim();
  const wantedPage = String(env.SOCIAL_FB_PAGE_ID || "").trim();
  const version = String(env.SOCIAL_GRAPH_VERSION || DEFAULT_VERSION).trim();
  const verdicts = [];
  const verdict = (ok, text) => verdicts.push(`${ok === true ? "OK  " : ok === false ? "STOP" : "NOTE"}  ${text}`);
  const finish = () => {
    print("\n=== RESULT ===");
    verdicts.forEach((v) => print(v));
    return verdicts;
  };

  print(`Meta access check (read only), Graph ${version}`);
  if (!token) {
    verdict(false, "SOCIAL_META_TOKEN is not set in .env");
    return finish();
  }
  if (!/^v\d+\.\d+$/.test(version)) {
    verdict(false, "SOCIAL_GRAPH_VERSION should look like v27.0");
    return finish();
  }

  let usage = 0;
  async function get(path, params, as = token) {
    try {
      const res = await http.request({
        method: "GET",
        url: `${HOST}/${version}/${path}`,
        params,
        headers: { Authorization: `Bearer ${as}` },
        timeout: 30000,
        maxRedirects: 0,
      });
      for (const h of ["x-app-usage", "x-business-use-case-usage"]) {
        const nums = String((res.headers || {})[h] || "").match(/"(call_count|total_time|total_cputime)":\s*(\d+)/g) || [];
        nums.forEach((n) => { usage = Math.max(usage, Number(n.split(":")[1])); });
      }
      return res.data || {};
    } catch (err) {
      throw problem(err);
    }
  }

  // ------------------------------------------------ 2. permissions, expiry
  print("\n--- Token and permissions ---");
  let scopes = null;
  try {
    const d = (await get("debug_token", { input_token: token })).data || {};
    const when = (s) => (s ? new Date(s * 1000).toISOString().slice(0, 10) : "never");
    print(`Valid: ${d.is_valid === true ? "yes" : "NO"}. Token expires: ${when(d.expires_at)}. Data access expires: ${when(d.data_access_expires_at)}`);
    if (d.is_valid !== true) verdict(false, "The token is not valid. Make a new one.");
    if (d.expires_at) verdict(null, `The token expires on ${when(d.expires_at)}. Better: make one that never expires.`);
    if (Array.isArray(d.scopes)) scopes = d.scopes;
  } catch (e) {
    print(`Token details: ${e.text}`);
    verdict(null, "The expiry date could not be read. Check it in Business settings.");
  }
  if (!scopes) {
    try {
      scopes = ((await get("me/permissions")).data || []).filter((p) => p.status === "granted").map((p) => p.permission);
    } catch (e) {
      print(`Permissions: ${e.text}`);
      if (e.code === 190) {
        verdict(false, "Meta does not accept the token.");
        return finish();
      }
    }
  }
  if (scopes) {
    const missing = NEEDED.filter((p) => !scopes.includes(p));
    const extra = scopes.filter((p) => !NEEDED.includes(p) && p !== "public_profile");
    NEEDED.forEach((p) => print(`  ${scopes.includes(p) ? "yes" : "NO "}  ${p}`));
    print(`  Others the token has: ${extra.join(", ") || "none"}`);
    // business_management alone being absent is no reason to stop: the reads below decide.
    if (missing.length) verdict(missing.every((p) => p === "business_management") ? null : false, `Missing permissions: ${missing.join(", ")}`);
    else verdict(true, "The token has every permission we need");
    if (extra.some((p) => p.startsWith("whatsapp"))) verdict(false, "This token can also use WhatsApp. Make a separate one for comments.");
  } else {
    verdict(null, "The list of permissions could not be read; the reads below show what works.");
  }

  // ------------------------------------------------- 1. Page and Instagram
  print("\n--- Page and Instagram account ---");
  let pages = [];
  try {
    pages = (await get("me/accounts", { fields: "id,access_token,tasks", limit: 100 })).data || [];
    print(`Pages the token reaches: ${pages.length}${pages.length ? ` (${pages.map((p) => p.id).join(", ")})` : ""}`);
  } catch (e) {
    print(`List of Pages: ${e.text}`);
  }
  if (!wantedPage) {
    verdict(false, "SOCIAL_FB_PAGE_ID is not set in .env. Use the Page id shown above.");
    return finish();
  }
  if (!/^\d+$/.test(wantedPage)) {
    verdict(false, "SOCIAL_FB_PAGE_ID must be digits only.");
    return finish();
  }
  const listed = pages.find((p) => String(p.id) === wantedPage);
  let pageToken = listed && listed.access_token;
  if (listed && listed.tasks) print(`Rights on the Page: ${listed.tasks.join(", ") || "none"}`);
  if (listed && listed.tasks && !listed.tasks.includes("MODERATE")) {
    verdict(null, "The system user lacks MODERATE on the Page, so replying and hiding will not work.");
  }
  if (!pageToken) {
    try {
      pageToken = (await get(wantedPage, { fields: "access_token" })).access_token;
    } catch (e) {
      print(`Page: ${e.text}`);
    }
  }
  if (!pageToken) {
    verdict(false, "The token does not reach the Page. Give the system user the Page in Business settings.");
    return finish();
  }
  verdict(true, `The Page is reached (id ${wantedPage})`);

  let ig = null;
  try {
    const acc = (await get(wantedPage, { fields: "instagram_business_account" }, pageToken)).instagram_business_account;
    if (acc) ig = await get(acc.id, { fields: "id,username,media_count" }, pageToken);
    print(ig ? `Instagram account id ${ig.id}, ${ig.media_count} posts` : "No Instagram account is linked to the Page");
  } catch (e) {
    print(`Instagram account: ${e.text}`);
  }
  verdict(Boolean(ig), ig ? "The linked Instagram account is reached" : "The Instagram account is not reached.");

  const since = now - DAYS * 86400000;
  const recent = (t) => new Date(String(t).replace(/([+-]\d\d)(\d\d)$/, "$1:$2")).getTime() >= since;
  const filled = (list, field) => list.filter((c) => c[field] !== undefined && c[field] !== null && c[field] !== "").length;

  // ------------------------------------------------- 3. Instagram comments
  if (ig) {
    print(`\n--- Instagram comments (last ${DAYS} days) ---`);
    try {
      const media = ((await get(`${ig.id}/media`, { fields: "id,comments_count,timestamp", limit: 50 }, pageToken)).data || []).filter((m) => recent(m.timestamp));
      const busy = media.filter((m) => m.comments_count > 0).slice(0, POSTS_TO_READ);
      const fields = "id,from,username,text,timestamp,hidden,parent_id";
      const top = [];
      const replies = [];
      let counted = 0;
      for (const m of busy) {
        counted += m.comments_count;
        const list = (await get(`${m.id}/comments`, { fields: `${fields},replies.limit(50){${fields}}`, limit: 50 }, pageToken)).data || [];
        for (const c of list) {
          top.push(c);
          replies.push(...((c.replies && c.replies.data) || []));
        }
      }
      const all = [...top, ...replies];
      const ours = (c) => (c.from && String(c.from.id) === String(ig.id)) || (c.username && c.username === ig.username);
      const others = all.filter((c) => !ours(c));
      print(`Posts: ${media.length}, with comments: ${media.filter((m) => m.comments_count > 0).length}, read now: ${busy.length}`);
      print(`Meta counts ${counted} comments on those; it gave ${top.length} comments and ${replies.length} replies`);
      print(`From other people: ${others.length}. With username: ${filled(others, "username")}. With text: ${filled(others, "text")}. With "from": ${filled(others, "from")}`);
      print(`Replies with parent_id: ${filled(replies, "parent_id")} of ${replies.length}. Hidden ones included: ${all.filter((c) => c.hidden).length}`);
      if (others.length) verdict(true, "Instagram: other people's comments come back");
      else if (counted) verdict(false, "Instagram: Meta counts comments but gives none from other people. The app may need to be Live or need App Review.");
      else verdict(null, "Instagram: no recent comments to test with. Comment on a post from a personal account with no role on the app, then run again.");
      if (others.length && filled(others, "username") < others.length) verdict(null, 'Instagram: some usernames are blank; the page will show "Instagram user"');
    } catch (e) {
      print(`Instagram comments: ${e.text}`);
      verdict(false, `Instagram comments cannot be read: ${e.text}`);
    }
  }

  // -------------------------------------------------- 4. Facebook comments
  print(`\n--- Facebook comments (last ${DAYS} days) ---`);
  try {
    const posts = ((await get(`${wantedPage}/posts`, { fields: "id,created_time,comments.filter(stream).limit(0).summary(true)", limit: 50 }, pageToken)).data || []).filter((p) => recent(p.created_time));
    const total = (p) => Number((p.comments && p.comments.summary && p.comments.summary.total_count) || 0);
    const busy = posts.filter((p) => total(p) > 0).slice(0, POSTS_TO_READ);
    const base = "id,from,message,created_time,parent{id},is_hidden";
    // Meta's reference does not list these two everywhere, so losing them must not lose the read.
    let fields = `${base},can_comment,can_hide`;
    const all = [];
    let counted = 0;
    for (const p of busy) {
      counted += total(p);
      const read = () => get(`${p.id}/comments`, { filter: "stream", fields, limit: 100 }, pageToken);
      let page;
      try {
        page = await read();
      } catch (e) {
        if (e.code !== 100 || fields === base) throw e;
        print("can_comment / can_hide are refused; reading without them");
        fields = base;
        page = await read();
      }
      all.push(...(page.data || []));
    }
    const others = all.filter((c) => !(c.from && String(c.from.id) === wantedPage));
    const named = others.filter((c) => c.from && c.from.name).length;
    print(`Posts: ${posts.length}, with comments: ${posts.filter((p) => total(p) > 0).length}, read now: ${busy.length}`);
    print(`Meta counts ${counted} comments on those; it gave ${all.length} (${filled(all, "parent")} are replies)`);
    print(`From other people: ${others.length}. With a name: ${named}. Name blank: ${others.length - named}. With text: ${filled(others, "message")}`);
    print(`can_comment given: ${filled(all, "can_comment")}, true: ${all.filter((c) => c.can_comment === true).length}. can_hide given: ${filled(all, "can_hide")}, true: ${all.filter((c) => c.can_hide === true).length}. is_hidden given: ${filled(all, "is_hidden")}`);
    if (others.length) verdict(true, "Facebook: other people's comments come back");
    else if (counted) verdict(false, "Facebook: Meta counts comments but gives none from other people. The app may need to be Live or need App Review.");
    else verdict(null, "Facebook: no recent comments to test with. Comment on a post from a personal account with no role on the app, then run again.");
    if (others.length > named) verdict(null, 'Facebook: some names are blank; the page will show "Facebook user"');
  } catch (e) {
    print(`Facebook comments: ${e.text}`);
    verdict(false, `Facebook comments cannot be read: ${e.text}`);
  }

  // --------------------------------------------------- 5. Facebook reviews
  print("\n--- Facebook reviews (a test only) ---");
  try {
    const r = (await get(`${wantedPage}/ratings`, { fields: "created_time", limit: 25 }, pageToken)).data || [];
    print(`Works: ${r.length} came back`);
    verdict(null, "Facebook reviews can be read (not part of this version)");
  } catch (e) {
    print(e.text);
    verdict(null, e.code === 12 ? "Facebook reviews are switched off by Meta (error 12), as expected" : `Facebook reviews cannot be read: ${e.text}`);
  }

  print(`\nHighest share of Meta's call limit used: ${usage}%`);
  return finish();
}

module.exports = { run, NEEDED };

// Run directly, or piped into `node -`; not when a test requires it.
if (!module.parent) {
  require("dotenv").config();
  run({ env: process.env, http: require("axios"), print: (s) => console.log(s) })
    .then((v) => { process.exitCode = v.some((x) => x.startsWith("STOP")) ? 1 : 0; })
    // The error itself is not printed: it could hold the request.
    .catch(() => { console.log("STOP  The check itself failed unexpectedly. Tell Claude."); process.exitCode = 1; });
}
