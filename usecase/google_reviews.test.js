/**
 * Google Reviews: the rules, on an in-memory repository.
 *   node --test usecase/google_reviews.test.js
 * The same scenarios run on MySQL in repository/google_reviews.mysql.test.js.
 */
const test = require("node:test");
const assert = require("node:assert");
const kit = require("../test_support/google_reviews");
const { config } = require("../constants/google_reviews");

for (const [title, run] of kit.scenarios) test(title, () => run(async () => kit.memoryRepo()));

test("one sync at a time; the nightly full read waits its turn", async () => {
  const h = await kit.harness(kit.memoryRepo());
  h.google.add("locations/1", "A");
  const first = h.uc.sync();
  assert.strictEqual(await h.uc.sync(), null);
  assert.strictEqual((await h.uc.syncNow(kit.ADMIN)).started, false);
  const full = h.uc.sync({ full: true, wait: true });
  await first;
  assert.deepStrictEqual(await full, { ok: 5, failed: 0 });
});

test("with nothing set the module is quiet and says what is missing", async () => {
  const c = config({});
  assert.deepStrictEqual([c.syncEnabled, c.postEnabled, c.contactPhone, c.missing.length], [false, false, "74022 99999", 3]);
  assert.strictEqual(config({ GOOGLE_REVIEWS_TOKEN_KEY: "short" }).tokenKey, null);
  const h = await kit.harness(kit.memoryRepo(), { connect: false });
  Object.keys(h.env).forEach((k) => delete h.env[k]);
  const s = await h.uc.status(kit.ADMIN);
  assert.deepStrictEqual([s.connection, s.configured, s.post_enabled], ["NOT_CONNECTED", false, false]);
  assert.strictEqual(s.missing.length, 3);
  await assert.rejects(h.uc.startConnect(kit.ADMIN), kit.refused("BusinessRuleError", /Missing on the server/));
  await h.uc.recoverPosting();
  await h.uc.purge();
});

test("no secret, sign-in code or review text reaches a log or an answer", async () => {
  const lines = [];
  const real = {};
  for (const m of ["log", "warn", "error", "info"]) { real[m] = console[m]; console[m] = (...a) => lines.push(a.map((x) => (typeof x === "string" ? x : require("util").inspect(x, { depth: 9 }))).join(" ")); }
  const write = process.stdout.write;
  process.stdout.write = (s, ...r) => { lines.push(String(s)); return write.call(process.stdout, "", ...r.filter((x) => typeof x === "function")); };
  const answers = [];
  try {
    const h = await kit.harness(kit.memoryRepo(), { connect: false });
    const url = (await h.uc.startConnect(kit.ADMIN)).url;
    const state = new URL(url).searchParams.get("state");
    h.google.fail.exchangeCode = () => { throw Object.assign(new Error("boom SECRET-code"), { config: { data: "client_secret=SECRET-client&code=SECRET-code" } }); };
    answers.push(await h.uc.finishConnect({ code: "SECRET-code", state }));
    await h.connect();
    const d = await h.drafted("R1", { comment: "PRIVATE-REVIEW" });
    answers.push(await h.uc.status(kit.ADMIN));
    h.google.fail = { putReply: () => { throw new Error("odd SECRET-refresh"); }, listReviews: () => { throw new Error("Google answered 500"); } };
    await h.uc.approve(kit.HEAD_OFFICE, d.reply_id, kit.textOf(d)).catch((e) => answers.push(e.message));
    await h.uc.sync();
    answers.push(await h.uc.status(kit.ADMIN), await h.uc.summary(kit.ADMIN));
    lines.push(`state:${lines.join("").includes(state)}`);
  } finally {
    process.stdout.write = write;
    Object.assign(console, real);
  }
  const text = lines.join("\n");
  assert.ok(text.includes("USECASE.GOOGLE_REVIEWS"), "logs were captured");
  assert.ok(text.includes("state:false"));
  assert.doesNotMatch(text, /SECRET|PRIVATE-REVIEW/);
  assert.doesNotMatch(JSON.stringify(answers), /SECRET|refresh_token|oauth_state/);
});
