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
    async insert({ employeeId, s3Key, contentType, fileSize, uploadedBy }) {
      rows.push({ employee_id: employeeId, s3_key: s3Key, content_type: contentType, file_size: fileSize, uploaded_by: uploadedBy, uploaded_at: "2026-12-01 10:00:00" });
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
    async getSignedReadUrl(key, seconds) {
      calls.signed.push({ key, seconds });
      return `https://signed.example/${key}?exp=${seconds}`;
    },
  };
};
const sniffAs = (mime) => async () => (mime ? { mime } : undefined);

test("no copy on file reads as missing, not as an error", async () => {
  const uc = createUsecase(fakeRepo(), fakeStorage(), sniffAs("image/jpeg"));
  assert.deepStrictEqual(await uc.status(7), { on_file: false, uploaded_at: null, content_type: null });
});

test("an upload is stored PRIVATELY under a random key and recorded; status then reads on file", async () => {
  const repo = fakeRepo();
  const storage = fakeStorage();
  const uc = createUsecase(repo, storage, sniffAs("image/jpeg"));
  const status = await uc.upload(7, { path: "/tmp/x", size: 1000 }, { actorEmployeeId: 3 });
  assert.strictEqual(status.on_file, true);
  assert.strictEqual(storage.calls.uploads.length, 1);
  assert.match(storage.calls.uploads[0].key, /^employee-aadhaar\/7\/[0-9a-f]{32}\.jpg$/);
  assert.strictEqual(repo.rows[0].uploaded_by, 3);
  assert.ok(!/^https?:/.test(repo.rows[0].s3_key), "a key is recorded, never a URL");
});

test("the type is judged from the bytes: anything but an image or PDF is refused before storage", async () => {
  const storage = fakeStorage();
  for (const mime of ["application/zip", "video/mp4", null]) {
    const uc = createUsecase(fakeRepo(), storage, sniffAs(mime));
    await assert.rejects(() => uc.upload(7, { path: "/tmp/x", size: 10 }), (e) => e.httpCode === 422);
  }
  assert.strictEqual(storage.calls.uploads.length, 0);
});

test("empty and oversize files are refused", async () => {
  const uc = createUsecase(fakeRepo(), fakeStorage(), sniffAs("application/pdf"));
  await assert.rejects(() => uc.upload(7, { path: "/tmp/x", size: 0 }), /empty/);
  await assert.rejects(() => uc.upload(7, { path: "/tmp/x", size: 11 * 1024 * 1024 }), /10 MB/);
});

test("the link is signed, short-lived, and for the NEWEST copy; none on file is a 404", async () => {
  const storage = fakeStorage();
  const uc = createUsecase(fakeRepo(), storage, sniffAs("application/pdf"));
  await assert.rejects(() => uc.signedUrl(7), (e) => e.httpCode === 404);
  await uc.upload(7, { path: "/a", size: 5 });
  await uc.upload(7, { path: "/b", size: 5 });
  const out = await uc.signedUrl(7);
  assert.strictEqual(out.expires_in, 300);
  assert.strictEqual(storage.calls.signed[0].key, storage.calls.uploads[1].key);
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
      keys: stack.find((h) => h.keys).keys,
      scoped: stack.some((h) => h.scope),
    });
  }
  const find = (method, path) => required.find((r) => r.method === method && r.path === path);
  assert.deepStrictEqual(find("get", "/employee/:employee_id/aadhaar-copy").keys, [P.VIEW_EMPLOYEES]);
  assert.deepStrictEqual(find("get", "/employee/:employee_id/aadhaar-copy/url").keys, [P.VIEW_EMPLOYEE_SENSITIVE]);
  assert.deepStrictEqual(find("post", "/employee/:employee_id/aadhaar-copy").keys, [P.EMPLOYEE_CREATE, P.EMPLOYEE_EDIT]);
  assert.ok(required.every((r) => r.scoped), "every route is branch scoped");
});
