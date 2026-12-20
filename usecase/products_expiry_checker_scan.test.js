const test = require("node:test");
const assert = require("node:assert");
const make = require("./products_expiry_checker");
const { cleanDate, cleanItem } = require("../services/expiry_photo_reader");

function memRepo() {
  const entries = [];
  const items = new Map();
  let nextId = 100;
  return {
    entries,
    items,
    searched: [],
    async searchItemMasterCandidates(terms) {
      this.searched.push(terms);
      return [
        { product_id: 7, de_name: "AASHIRVAAD ATTA 5KG", brand_name: "Aashirvaad", measure: "5", measure_in: "kg" },
        { product_id: 8, de_name: "AASHIRVAAD ATTA 10KG", brand_name: "Aashirvaad", measure: "10", measure_in: "kg" },
      ];
    },
    async findByProductAndExpiry(product_id, expiry_date) {
      return entries.find((e) => e.product_id === product_id && e.expiry_date === expiry_date) || null;
    },
    async create(data) {
      const row = { ...data, products_expiry_checker_id: nextId++ };
      entries.push(row);
      return { code: 200, products_expiry_checker_id: row.products_expiry_checker_id };
    },
    async update() {
      return { code: 200 };
    },
    async upsertItem(d) {
      items.set(`${d.products_expiry_checker_id}|${d.branch_id}`, d);
      return { code: 200 };
    },
  };
}

const readItem = {
  product_name: "Shudh Chakki Atta",
  brand: "Aashirvaad",
  variant: "",
  net_quantity: "5 kg",
  mrp: "285",
  batch_no: "B12",
  mfg_date: "2026-10-01",
  expiry_date: "2027-03-31",
  expiry_basis: "computed_from_mfg",
  date_text: "PKD 01/10/26 BEST BEFORE 6 MONTHS",
  confidence: 0.9,
  notes: "",
};

test("search terms: brand first, units and tiny numbers dropped", () => {
  assert.deepStrictEqual(make.buildSearchTerms(readItem), ["aashirvaad", "shudh", "chakki", "atta", "5kg"]);
  assert.deepStrictEqual(make.buildSearchTerms({ brand: "Amul", product_name: "Taaza", net_quantity: "500 ml" }), [
    "amul",
    "taaza",
    "500ml",
    "500",
  ]);
});

test("dates are validated, not trusted", () => {
  assert.strictEqual(cleanDate("2027-02-28"), "2027-02-28");
  assert.strictEqual(cleanDate("2027-02-30"), "");
  assert.strictEqual(cleanDate("08/27"), "");
  const c = cleanItem({ ...readItem, expiry_date: "31/03/2027", confidence: 3 });
  assert.strictEqual(c.expiry_date, "");
  assert.strictEqual(c.expiry_basis, "not_found");
  assert.strictEqual(c.confidence, 1);
});

test("scan: match preselected only above threshold, only from offered candidates", async () => {
  const repo = memRepo();
  const reader = {
    async readPhotos() {
      return { model: "m", photo_issue: "", items: [cleanItem(readItem), cleanItem({ ...readItem, brand: "Tata" })] };
    },
    async matchToItemMaster() {
      return {
        0: { product_id: 7, confidence: 0.92, reason: "same brand and size" },
        1: { product_id: 8, confidence: 0.4, reason: "unsure" },
      };
    },
  };
  const out = await make(repo, reader).scanPhotos({ photos: [{ url: "x" }], today: "2026-12-20" });
  assert.strictEqual(out.items.length, 2);
  assert.strictEqual(out.items[0].match.product_id, 7);
  assert.strictEqual(out.items[0].match.preselect, true);
  assert.strictEqual(out.items[0].days_left, 101);
  assert.strictEqual(out.items[1].match.preselect, false);
  assert.strictEqual(out.items[0].candidates[0].size, "5 kg");
});

test("scan: a failed match call still returns the read and the candidates", async () => {
  const repo = memRepo();
  const reader = {
    async readPhotos() {
      return { model: "m", photo_issue: "", items: [cleanItem(readItem)] };
    },
    async matchToItemMaster() {
      throw new Error("boom");
    },
  };
  const out = await make(repo, reader).scanPhotos({ photos: [{ url: "x" }], today: "2026-12-20" });
  assert.strictEqual(out.items[0].match.product_id, null);
  assert.strictEqual(out.items[0].candidates.length, 2);
});

test("save: new entry for a new product+expiry, branch qty on an existing one", async () => {
  const repo = memRepo();
  const uc = make(repo, {});
  const first = await uc.saveScan({
    branch_id: 3,
    ref_file: "https://s3/expiry-checker/a.jpg",
    ref_file_2: "https://s3/expiry-checker/b.jpg",
    rows: [{ product_id: 7, expiry_date: "2027-03-31", qty: 12 }],
    created_by: 55,
  });
  assert.strictEqual(first.data[0].created, true);
  assert.strictEqual(repo.entries[0].source, "photo_scan");
  assert.strictEqual(repo.entries[0].ref_file_2, "https://s3/expiry-checker/b.jpg");

  const again = await uc.saveScan({
    branch_id: 4,
    rows: [{ product_id: 7, expiry_date: "2027-03-31", qty: 5 }],
    created_by: 56,
  });
  assert.strictEqual(again.data[0].created, false);
  assert.strictEqual(repo.entries.length, 1);
  assert.strictEqual(repo.items.get("100|4").qty, 5);
  assert.strictEqual(repo.items.get("100|3").qty, 12);
});
