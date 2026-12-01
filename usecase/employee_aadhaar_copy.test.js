const test = require("node:test");
const assert = require("node:assert");
const createUsecase = require("./employee_aadhaar_copy");
const createRoutes = require("../routes/employee_aadhaar_copy");
const P = require("../constants/hr_permissions");

const fakeRepo = () => {
  const rows = [];
  return {
    rows,
    async latest(employeeId) {
      const mine = rows.filter((r) => r.employee_id === employeeId);
      return mine.length ? mine[mine.length - 1] : null;
    },
    async latestFile(employeeId) {
      const mine = rows.filter((r) => r.employee_id === employeeId);
      return mine.length ? mine[mine.length - 1] : null;
    },
    async insert({ employeeId, s3Key = null, fileData = null, contentType, fileSize, uploadedBy, checkMethod, aadhaarLast4 }) {
      rows.push({ employee_id: employeeId, s3_key: s3Key, file_data: fileData, content_type: contentType, file_size: fileSize, uploaded_by: uploadedBy, check_method: checkMethod, aadhaar_last4: aadhaarLast4, uploaded_at: "2026-12-01 10:00:00" });
      return rows.length;
    },
  };
};
const fakeStorage = () => {
  const calls = { uploads: [], signed: [] };
  return {
    calls,
    async uploadPrivateFile(path, key, contentType) {
      calls.uploads.push({ path, key, contentType });
      return key;
    },
    async getObjectBuffer(key) {
      calls.signed.push({ key });
      return Buffer.from(`S3:${key}`);
    },
  };
};
const sniffAs = (mime) => async () => (mime ? { mime } : undefined);
// The compression is Jimp's; here it is a stand-in so no image file is needed.
const mk = (repo, storage, sniff, opts = {}) =>
  createUsecase(repo, storage, sniff, { compress: async () => Buffer.from("JPEG-BYTES"), ...opts });

test("no copy on file reads as missing, not as an error", async () => {
  const uc = mk(fakeRepo(), fakeStorage(), sniffAs("image/jpeg"));
  assert.deepStrictEqual(await uc.status(7), { on_file: false, uploaded_at: null, content_type: null, aadhaar_last4: null });
});

test("an upload is compressed and stored IN THE DATABASE - never on S3; status then reads on file", async () => {
  const repo = fakeRepo();
  const storage = fakeStorage();
  const uc = mk(repo, storage, sniffAs("image/png"));
  const status = await uc.upload(7, { path: "/tmp/x", size: 1000 }, { actorEmployeeId: 3 });
  assert.strictEqual(status.on_file, true);
  assert.strictEqual(storage.calls.uploads.length, 0, "nothing goes to S3");
  assert.strictEqual(repo.rows[0].s3_key, null);
  assert.strictEqual(repo.rows[0].file_data.toString(), "JPEG-BYTES");
  assert.strictEqual(repo.rows[0].content_type, "image/jpeg", "stored as a JPEG whatever came in");
  assert.strictEqual(repo.rows[0].file_size, 10);
  assert.strictEqual(repo.rows[0].uploaded_by, 3);
});

test("the type is judged from the bytes: anything but a JPG or PNG is refused before storage", async () => {
  const storage = fakeStorage();
  for (const mime of ["application/zip", "video/mp4", "application/pdf", "image/webp", null]) {
    const uc = mk(fakeRepo(), storage, sniffAs(mime));
    await assert.rejects(() => uc.upload(7, { path: "/tmp/x", size: 10 }), (e) => e.httpCode === 422);
  }
  assert.strictEqual(storage.calls.uploads.length, 0);
});

test("empty and oversize files are refused", async () => {
  const uc = mk(fakeRepo(), fakeStorage(), sniffAs("image/png"));
  await assert.rejects(() => uc.upload(7, { path: "/tmp/x", size: 0 }), /empty/);
  await assert.rejects(() => uc.upload(7, { path: "/tmp/x", size: 11 * 1024 * 1024 }), /10 MB/);
});

test("the file is the NEWEST copy's bytes; an older S3 copy is read from S3; none on file is a 404", async () => {
  const storage = fakeStorage();
  const repo = fakeRepo();
  const uc = mk(repo, storage, sniffAs("image/png"));
  await assert.rejects(() => uc.file(7), (e) => e.httpCode === 404);
  repo.rows.push({ employee_id: 7, s3_key: "employee-aadhaar/7/old.jpg", file_data: null, content_type: "image/jpeg" });
  assert.strictEqual((await uc.file(7)).buffer.toString(), "S3:employee-aadhaar/7/old.jpg");
  await uc.upload(7, { path: "/a", size: 5 });
  const out = await uc.file(7);
  assert.strictEqual(out.contentType, "image/jpeg");
  assert.strictEqual(out.buffer.toString(), "JPEG-BYTES");
});

test("an older S3 copy that S3 cannot serve says to upload it again", async () => {
  const repo = fakeRepo();
  repo.rows.push({ employee_id: 7, s3_key: "k", file_data: null, content_type: "image/jpeg" });
  const uc = mk(repo, { getObjectBuffer: async () => { throw new Error("AccessDenied"); } }, sniffAs("image/png"));
  await assert.rejects(() => uc.file(7), (e) => e.httpCode === 503 && /Upload it again/.test(e.message));
});

test("routes: status needs view_employees, the link needs view_employee_sensitive, upload create OR edit - all branch scoped", () => {
  const required = [];
  const permissions = { require: (...keys) => { const mw = (req, res, next) => next(); mw.keys = keys; return mw; } };
  const branchScope = { requireEmployeeInScope: () => { const mw = (req, res, next) => next(); mw.scope = true; return mw; } };
  const routes = createRoutes({}, permissions, branchScope);
  for (const layer of routes.getRouter().stack) {
    const r = layer.route;
    const stack = r.stack.map((s) => s.handle);
    required.push({
      path: r.path,
      method: Object.keys(r.methods)[0],
      keys: (stack.find((h) => h.keys) || {}).keys,
      scoped: stack.some((h) => h.scope),
    });
  }
  const find = (method, path) => required.find((r) => r.method === method && r.path === path);
  assert.deepStrictEqual(find("get", "/employee/:employee_id/aadhaar-copy").keys, [P.VIEW_EMPLOYEES]);
  assert.deepStrictEqual(find("get", "/employee/:employee_id/aadhaar-copy/file").keys, [P.VIEW_EMPLOYEE_SENSITIVE]);
  assert.ok(!find("get", "/employee/:employee_id/aadhaar-copy/url"), "no link to the copy is ever handed out");
  assert.deepStrictEqual(find("post", "/employee/:employee_id/aadhaar-copy").keys, [P.EMPLOYEE_CREATE, P.EMPLOYEE_EDIT]);
  assert.deepStrictEqual(find("post", "/aadhaar-copy/check").keys, [P.EMPLOYEE_CREATE, P.EMPLOYEE_EDIT]);
  assert.ok(!find("post", "/aadhaar-copy/check").scoped, "check-only names no employee, so there is nothing to scope");
  assert.ok(
    required.filter((r) => r.path.startsWith("/employee/")).every((r) => r.scoped),
    "every route that names an employee is branch scoped"
  );
});

test("IT MUST BE AN AADHAAR: a file the check refuses is never stored, and the reason is specific", async () => {
  const storage = fakeStorage();
  const repo = fakeRepo();
  const check = (reason) => ({ check: async () => ({ ok: false, method: null, last4: null, reason }) });
  for (const [reason, said] of [["not_aadhaar", /does not look like an Aadhaar/], ["qr_not_genuine", /not signed by UIDAI/], ["unreadable", /could not be read/]]) {
    const uc = mk(repo, storage, sniffAs("image/jpeg"), { check: check(reason) });
    await assert.rejects(() => uc.upload(7, { path: "/tmp/x", size: 10 }), said);
  }
  assert.strictEqual(storage.calls.uploads.length, 0);
  assert.strictEqual(repo.rows.length, 0);
});

test("a passing check is recorded with how it passed; a VERIFIED employee's copy must be their own", async () => {
  const repo = fakeRepo();
  const pass = { check: { check: async () => ({ ok: true, method: "secure_qr", last4: "0124" }) } };
  const own = mk(repo, fakeStorage(), sniffAs("image/jpeg"), { ...pass, getVerifiedLast4: async () => "0124" });
  await own.upload(7, { path: "/tmp/x", size: 10 });
  assert.strictEqual(repo.rows[0].check_method, "secure_qr");
  assert.strictEqual(repo.rows[0].aadhaar_last4, "0124");

  const someoneElse = mk(fakeRepo(), fakeStorage(), sniffAs("image/jpeg"), { ...pass, getVerifiedLast4: async () => "9999" });
  await assert.rejects(() => someoneElse.upload(7, { path: "/tmp/x", size: 10 }), /ends 0124.*ends 9999/);

  const notYetVerified = mk(fakeRepo(), fakeStorage(), sniffAs("image/jpeg"), { ...pass, getVerifiedLast4: async () => null });
  assert.strictEqual((await notYetVerified.upload(7, { path: "/tmp/x", size: 10 })).on_file, true);
});

test("check-only runs the same checks and stores nothing", async () => {
  const storage = fakeStorage();
  const repo = fakeRepo();
  const ok = mk(repo, storage, sniffAs("image/jpeg"), { check: { check: async () => ({ ok: true, method: "ocr", last4: "0124" }) } });
  assert.deepStrictEqual(await ok.checkOnly({ path: "/tmp/x", size: 10 }), {
    ok: true,
    method: "ocr",
    last4: "0124",
    ocr_text: "",
    qr_data: null,
  });
  const no = mk(repo, storage, sniffAs("image/jpeg"), { check: { check: async () => ({ ok: false, reason: "not_aadhaar" }) } });
  await assert.rejects(() => no.checkOnly({ path: "/tmp/x", size: 10 }), /does not look like an Aadhaar/);
  await assert.rejects(() => ok.checkOnly({ path: "/tmp/x", size: 0 }), /empty/);
  assert.strictEqual(storage.calls.uploads.length, 0);
  assert.strictEqual(repo.rows.length, 0);
});

test("the real compression: a large photo is stored as a JPEG no bigger than 1600px", async () => {
  const Jimp = require("jimp");
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aadhaar-copy-")), "big.png");
  const img = new Jimp(3000, 2000, 0xddddddff);
  for (let x = 0; x < 3000; x += 50) img.scan(x, 0, 20, 2000, (px, py, i) => img.bitmap.data.fill(40, i, i + 3));
  await img.writeAsync(file);
  const repo = fakeRepo();
  const uc = createUsecase(repo, fakeStorage(), sniffAs("image/png"));
  await uc.upload(7, { path: file, size: fs.statSync(file).size });
  const stored = await Jimp.read(repo.rows[0].file_data);
  assert.strictEqual(stored.getMIME(), "image/jpeg");
  assert.ok(Math.max(stored.bitmap.width, stored.bitmap.height) <= 1600);
  assert.ok(repo.rows[0].file_size < 600 * 1024, "a few hundred KB at most");
});
