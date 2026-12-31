/**
 * Team Payslips download migration: one additive column on the view log.
 *
 *   node --test migrations/team_payslip_download.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const NAME = "20270121120000-team-payslip-download";
const dir = path.join(__dirname, "mysql/migrations");
const strip = (sql) => sql.replace(/--[^\n]*/g, "");
const up = strip(fs.readFileSync(path.join(dir, "sqls", `${NAME}-up.sql`), "utf8"));
const down = strip(fs.readFileSync(path.join(dir, "sqls", `${NAME}-down.sql`), "utf8"));

describe("the team payslip download migration", () => {
  it("has a unique timestamp, runs after the team payslips migration, and reads its own files", () => {
    const all = fs.readdirSync(dir).filter((f) => f.endsWith(".js")).map((f) => f.replace(/\.js$/, ""));
    assert.deepEqual(all.filter((f) => f.slice(0, 14) === NAME.slice(0, 14)), [NAME]);
    assert.ok(NAME > "20270120120000-team-payslips");
    const js = fs.readFileSync(path.join(dir, `${NAME}.js`), "utf8");
    assert.ok(js.includes(`${NAME}-up.sql`) && js.includes(`${NAME}-down.sql`));
  });

  it("only adds the action column, defaulting existing rows to VIEW; no permission changes", () => {
    const statements = up.split(";").map((x) => x.trim()).filter(Boolean);
    assert.equal(statements.length, 1);
    assert.match(statements[0], /^ALTER TABLE `team_payslip_view_log`\s+ADD COLUMN `action` ENUM\('VIEW','DOWNLOAD'\) NOT NULL DEFAULT 'VIEW'/);
    assert.ok(!/permission/i.test(up));
  });

  it("down drops only that column", () => {
    assert.deepEqual(down.split(";").map((x) => x.trim()).filter(Boolean), ["ALTER TABLE `team_payslip_view_log` DROP COLUMN `action`"]);
  });
});
