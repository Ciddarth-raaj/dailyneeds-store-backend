/**
 * Team Payslips migration: the view key (granted to nobody) and the
 * append-only view log. Nothing existing is altered.
 *
 *   node --test migrations/team_payslips.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const P = require("../constants/hr_permissions");

const NAME = "20270120120000-team-payslips";
const dir = path.join(__dirname, "mysql/migrations");
const strip = (sql) => sql.replace(/--[^\n]*/g, "");
const up = strip(fs.readFileSync(path.join(dir, "sqls", `${NAME}-up.sql`), "utf8"));
const down = strip(fs.readFileSync(path.join(dir, "sqls", `${NAME}-down.sql`), "utf8"));

describe("the team payslips migration", () => {
  it("has a unique timestamp and its runner reads its own files", () => {
    const all = fs.readdirSync(dir).filter((f) => f.endsWith(".js")).map((f) => f.replace(/\.js$/, ""));
    assert.deepEqual(all.filter((f) => f.slice(0, 14) === NAME.slice(0, 14)), [NAME]);
    const js = fs.readFileSync(path.join(dir, `${NAME}.js`), "utf8");
    assert.ok(js.includes(`${NAME}-up.sql`) && js.includes(`${NAME}-down.sql`));
  });

  it("declares view_team_payslips idempotently and grants it to nobody", () => {
    assert.equal(P.VIEW_TEAM_PAYSLIPS, "view_team_payslips");
    assert.match(up, /INSERT INTO `all_permissions`[\s\S]*'view_team_payslips'[\s\S]*WHERE NOT EXISTS/);
    assert.ok(!/INSERT INTO `permissions`/.test(up));
  });

  it("only creates the view log; no existing table is altered or written", () => {
    assert.ok(!/\b(ALTER|DROP|UPDATE|DELETE)\b/i.test(up));
    assert.deepEqual(up.match(/CREATE TABLE[^`]*`(\w+)`/g).length, 1);
    assert.match(up, /CREATE TABLE IF NOT EXISTS `team_payslip_view_log`/);
  });

  it("down drops the log and removes the key and any grant of it", () => {
    const statements = down.split(";").map((x) => x.trim()).filter(Boolean);
    assert.deepEqual(statements, [
      "DROP TABLE IF EXISTS `team_payslip_view_log`",
      "DELETE FROM `permissions` WHERE `permission_key` = 'view_team_payslips'",
      "DELETE FROM `all_permissions` WHERE `permission_key` = 'view_team_payslips'",
    ]);
  });
});
