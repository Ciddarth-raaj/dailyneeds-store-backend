const test = require("node:test");
const assert = require("node:assert");
const makeUsecase = require("./expiry_log");
const makeRepo = require("../repository/expiry_log");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** In-memory store whose check and insert are slow, so racing saves overlap. */
function fakeRepo(withLock) {
  const rows = [];
  return {
    rows,
    withLock,
    getOutlet: async (id) => ({ outlet_id: id, outlet_code: "VS" }),
    getItem: async (code) => ({ product_id: code, de_display_name: "Almond Krunch" }),
    findItemsByBarcode: async () => [],
    findOpenDuplicate: async (row) => {
      await sleep(20);
      return rows.find((r) => r.item_code === row.item_code && r.expiry_date === row.expiry_date) || null;
    },
    insert: async (row) => {
      await sleep(20);
      rows.push({ ...row, id: rows.length + 1 });
      return rows.length;
    },
    update: async () => {},
    getById: async (id) => rows.find((r) => r.id === id),
  };
}

const BODY = { item_code: 126333, capture_mode: "barcode", precision: "day", expiry: "2026-12-31", qty: 672 };

test("concurrent saves of one entry: one insert, the rest get the duplicate warning", async () => {
  const locks = new Map();
  // Same semantics as GET_LOCK: one holder per name, others wait.
  const withLock = async (name, fn) => {
    while (locks.has(name)) await locks.get(name);
    let done;
    locks.set(name, new Promise((r) => (done = r)));
    try {
      return await fn();
    } finally {
      locks.delete(name);
      done();
    }
  };
  const repo = fakeRepo(withLock);
  const uc = makeUsecase(repo);
  uc.today = () => "2026-12-20";
  const results = await Promise.all(Array.from({ length: 10 }, () => uc.save({ ...BODY }, 7, 1)));
  assert.strictEqual(repo.rows.length, 1);
  assert.strictEqual(results.filter((r) => r.entry).length, 1);
  assert.strictEqual(results.filter((r) => r.duplicate).length, 9);
});

const URL = process.env.MYSQL_TEST_URL;
test("withLock serialises callers on a real MySQL/MariaDB pool", { skip: !URL && "MYSQL_TEST_URL not set" }, async () => {
  const pool = require("mysql").createPool(`${URL}${URL.includes("?") ? "&" : "?"}connectionLimit=6`);
  try {
    const real = makeRepo(pool);
    const repo = fakeRepo((name, fn) => real.withLock(name, fn));
    const uc = makeUsecase(repo);
    uc.today = () => "2026-12-20";
    const results = await Promise.all(Array.from({ length: 8 }, () => uc.save({ ...BODY }, 7, 1)));
    assert.strictEqual(repo.rows.length, 1);
    assert.strictEqual(results.filter((r) => r.duplicate).length, 7);
  } finally {
    await new Promise((r) => pool.end(r));
  }
});
