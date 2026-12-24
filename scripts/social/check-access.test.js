/** node --test scripts/social/check-access.test.js */
const test = require("node:test");
const assert = require("node:assert");
const { run, NEEDED } = require("./check-access");

const NOW = Date.parse("2026-12-24T06:00:00Z");
const fail = (code, status = 400) => { throw Object.assign(new Error("SECRET-sys in message"), { config: { headers: "SECRET-sys" }, response: { status, data: { error: { code, message: "bad SECRET-sys", error_subcode: 33 } } } }); };

/** A fake Meta; `over` replaces answers by path. */
function meta(over = {}) {
  const calls = [];
  const answers = {
    debug_token: () => ({ data: { is_valid: true, expires_at: 0, scopes: NEEDED } }),
    "me/accounts": () => ({ data: [{ id: "111", access_token: "SECRET-page", tasks: ["MODERATE", "CREATE_CONTENT"] }] }),
    111: () => ({ instagram_business_account: { id: "222" } }),
    222: () => ({ id: "222", username: "dailyneeds", media_count: 9 }),
    "222/media": () => ({ data: [{ id: "m1", comments_count: 3, timestamp: "2026-12-20T10:00:00+0000" }, { id: "old", comments_count: 9, timestamp: "2026-01-01T10:00:00+0000" }] }),
    "m1/comments": () => ({ data: [{ id: "c1", username: "PRIVATE-name", text: "PRIVATE-text", replies: { data: [{ id: "c2", username: "dailyneeds", from: { id: "222" }, text: "PRIVATE-ours", parent_id: "c1" }] } }] }),
    "111/posts": () => ({ data: [{ id: "p1", created_time: "2026-12-21T10:00:00+0000", comments: { summary: { total_count: 2 } } }] }),
    "p1/comments": () => ({ data: [{ id: "f1", message: "PRIVATE-text", can_comment: true, can_hide: true, is_hidden: false }, { id: "f2", from: { id: "111", name: "Daily Needs" }, message: "x", parent: { id: "f1" } }] }),
    "111/ratings": () => fail(12),
    ...over,
  };
  return {
    calls,
    async request(req) {
      calls.push(req);
      const path = req.url.replace("https://graph.facebook.com/v27.0/", "");
      assert.ok(answers[path], `unexpected call ${path}`);
      return { data: answers[path](req), headers: { "x-app-usage": '{"call_count":7,"total_time":3}' } };
    },
  };
}
async function check(over, env = {}) {
  const http = meta(over);
  const lines = [];
  const v = await run({ env: { SOCIAL_META_TOKEN: "SECRET-sys", SOCIAL_FB_PAGE_ID: "111", ...env }, http, print: (s) => lines.push(s), now: NOW });
  const text = lines.join("\n");
  assert.doesNotMatch(text, /SECRET|PRIVATE|graph\.facebook\.com/, "no token, name, text or address is printed");
  assert.ok(http.calls.every((c) => c.method === "GET" && !c.data), "only reads");
  assert.ok(http.calls.every((c) => /^Bearer SECRET-/.test(c.headers.Authorization) && !c.url.includes("SECRET")));
  return { v, text, stop: v.filter((x) => x.startsWith("STOP")), http };
}

test("a good token: everything reported, blank Facebook names noted, no stop", async () => {
  const { stop, text, http } = await check();
  assert.deepStrictEqual(stop, []);
  assert.match(text, /Token expires: never/);
  assert.match(text, /gave 1 comments and 1 replies/);
  assert.match(text, /From other people: 1\. With a name: 0\. Name blank: 1/);
  assert.match(text, /Facebook user/);
  assert.match(text, /error 12\), as expected/);
  assert.match(text, /limit used: 7%/);
  assert.ok(!http.calls.some((c) => c.url.includes("/old/")), "posts past 60 days are left alone");
});

test("comments counted but not given means STOP: the app is not allowed to see customers", async () => {
  const { stop } = await check({ "m1/comments": () => ({ data: [] }), "p1/comments": () => ({ data: [{ id: "f2", from: { id: "111", name: "Daily Needs" } }] }) });
  assert.strictEqual(stop.length, 2);
  stop.forEach((s) => assert.match(s, /Live or need App Review/));
});

test("no comments at all is not called a success or a failure", async () => {
  const { v, stop } = await check({ "222/media": () => ({ data: [] }), "111/posts": () => ({ data: [] }) });
  assert.deepStrictEqual(stop, []);
  assert.strictEqual(v.filter((x) => /no recent comments to test with/.test(x)).length, 2);
});

test("unknown can_hide does not lose the read", async () => {
  const { stop, text } = await check({ "p1/comments": (r) => (r.params.fields.includes("can_hide") ? fail(100) : { data: [{ id: "f1", from: { id: "9", name: "PRIVATE-name" } }] }) });
  assert.deepStrictEqual(stop, []);
  assert.match(text, /reading without them/);
});

test("missing rights, a bad token and a missing Page are explained", async () => {
  let r = await check({ debug_token: () => ({ data: { is_valid: true, scopes: ["pages_show_list", "whatsapp_business_messaging"] } }) });
  assert.match(r.stop.join(), /Missing permissions: .*instagram_manage_comments/);
  assert.match(r.stop.join(), /also use WhatsApp/);
  r = await check({ debug_token: () => fail(190), "me/permissions": () => fail(190) });
  assert.match(r.stop.join(), /does not accept the token/);
  r = await check({ "me/accounts": () => ({ data: [] }), 111: () => fail(100) });
  assert.match(r.stop.join(), /does not reach the Page/);
  r = await check({}, { SOCIAL_FB_PAGE_ID: "" });
  assert.match(r.text, /reaches: 1 \(111\)/);
  assert.match(r.stop.join(), /SOCIAL_FB_PAGE_ID is not set/);
  r = await check({}, { SOCIAL_META_TOKEN: "" });
  assert.strictEqual(r.http.calls.length, 0);
});

test("permissions fall back to me/permissions; a failed read keeps going and shows only the code", async () => {
  const { stop, text } = await check({
    debug_token: () => fail(100),
    "me/permissions": () => ({ data: NEEDED.map((permission) => ({ permission, status: "granted" })) }),
    "222/media": () => fail(10, 403),
  });
  assert.strictEqual(stop.length, 1);
  assert.match(text, /HTTP 403, error 10\/33/);
  assert.match(text, /Facebook: other people's comments come back/);
});
