/**
 * Google Reviews against a real MySQL, with the module's real migration files.
 * Skipped unless GR_TEST_MYSQL points at a SCRATCH database:
 *
 *   GR_TEST_MYSQL=mysql://user:pass@127.0.0.1:3306/scratch node --test repository/google_reviews.mysql.test.js
 *
 * It DROPS google_review*, ai_call_log, outlets, permissions and
 * all_permissions in that database.
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const mysql = require("mysql");
const createRepo = require("./google_reviews");
const kit = require("../test_support/google_reviews");

const URL_ = process.env.GR_TEST_MYSQL;
const sql = (n) => fs.readFileSync(path.join(__dirname, "..", "migrations", "mysql", "migrations", "sqls", n), "utf8");

test("google reviews on MySQL", { skip: !URL_ && "set GR_TEST_MYSQL to a scratch database" }, async (t) => {
  const u = new URL(URL_);
  // The options of drivers/mysql.js, including its default 3-byte charset.
  const pool = mysql.createPool({
    connectionLimit: 10, host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password), database: u.pathname.slice(1), multipleStatements: true,
    supportBigNumbers: true, bigNumberStrings: true,
  });
  const q = (s, p = []) => new Promise((res, rej) => pool.query(s, p, (e, r) => (e ? rej(e) : res(r))));
  t.after(() => pool.end());
  const up = sql("20270219120000-google-reviews-up.sql");
  const down = sql("20270219120000-google-reviews-down.sql");

  await q("DROP TABLE IF EXISTS google_review_reply, google_review, google_review_location, google_review_connection, ai_call_log, outlets, permissions, all_permissions");
  await q(`CREATE TABLE permissions (permission_key VARCHAR(100) NOT NULL, designation_id INT NOT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE);
    CREATE TABLE all_permissions (permission_id INT AUTO_INCREMENT PRIMARY KEY, permission_key VARCHAR(45) NULL, status TINYINT NULL DEFAULT 1);
    CREATE TABLE outlets (outlet_id INT PRIMARY KEY, outlet_name VARCHAR(255), outlet_nickname VARCHAR(100), is_active TINYINT) DEFAULT CHARSET=utf8;
    CREATE TABLE ai_call_log (id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, purpose VARCHAR(32) NOT NULL DEFAULT 'expiry_log', employee_id INT NULL,
      model VARCHAR(64) NOT NULL, input_tokens INT NOT NULL DEFAULT 0, output_tokens INT NOT NULL DEFAULT 0, cost_usd DECIMAL(10,6) NOT NULL DEFAULT 0,
      latency_ms INT NOT NULL DEFAULT 0, result_json TEXT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  for (const o of kit.OUTLETS) await q("INSERT INTO outlets SET ?", o);

  await t.test("migration: up twice, down, up; keys only, nothing granted", async () => {
    await q(up);
    await q(up);
    const keys = await q("SELECT permission_key FROM all_permissions ORDER BY permission_key");
    assert.deepStrictEqual(keys.map((k) => k.permission_key), ["manage_google_reviews", "reply_google_reviews", "view_google_reviews"]);
    assert.strictEqual((await q("SELECT * FROM permissions")).length, 0);
    await q(down);
    assert.strictEqual((await q("SHOW TABLES LIKE 'google_review%'")).length, 0);
    assert.strictEqual((await q("SELECT * FROM all_permissions")).length, 0);
    await q(up);
  });

  const cleanRepo = async () => {
    await q(`SET FOREIGN_KEY_CHECKS = 0; TRUNCATE google_review_reply; TRUNCATE google_review; TRUNCATE google_review_location;
      TRUNCATE google_review_connection; TRUNCATE ai_call_log; SET FOREIGN_KEY_CHECKS = 1; INSERT INTO google_review_connection (connection_id) VALUES (1)`);
    const repo = createRepo(pool);
    const str = (rows) => rows.map((r) => ({ ...r }));
    // Read back over a 4-byte connection-independent path, in the shape the scenarios expect.
    repo.all = async () => ({
      conn: str(await q("SELECT * FROM google_review_connection"))[0],
      locations: str(await q("SELECT * FROM google_review_location ORDER BY location_name")),
      reviews: str(await q("SELECT review_id, location_id, fetched_at FROM google_review ORDER BY google_review_id")),
      replies: await Promise.all((await q("SELECT reply_id FROM google_review_reply ORDER BY reply_id")).map((r) => repo.getReply(r.reply_id))),
      aiCalls: str(await q("SELECT * FROM ai_call_log ORDER BY id")),
    });
    return repo;
  };
  // One database, so the scenarios run one after another.
  for (const [title, run] of kit.scenarios) await t.test(title, () => run(cleanRepo));

  await t.test("review ids are case sensitive", async () => {
    const h = await kit.harness(await cleanRepo());
    h.google.add("locations/1", "AbC");
    h.google.add("locations/1", "aBc");
    await h.uc.sync();
    assert.strictEqual((await h.reviews()).length, 2);
  });

  await t.test("a database error carries no SQL (it would hold customer text)", async () => {
    const repo = createRepo(pool);
    await assert.rejects(repo.q("SELECT ? FROM no_such_table", ["PRIVATE"]), (e) => {
      assert.ok(!require("util").inspect(e, { depth: 5 }).includes("PRIVATE"));
      return e.code === "ER_NO_SUCH_TABLE";
    });
  });
});
