process.env.AADHAAR_ENCRYPTION_KEY = "0".repeat(63) + "1"; // 32 bytes, test only
process.env.AADHAAR_FINGERPRINT_KEY = "test-fingerprint-key-at-least-32-chars-long";

const test = require("node:test");
const assert = require("node:assert");
const secureQr = require("../utils/aadhaar_secure_qr");
const { jp2ToPngDataUri } = require("../utils/jp2_to_png");
const createUsecase = require("./employee_aadhaar");

const { uidai, stranger, PHOTO, AADHAAR, LAST4, buildQr } = require("../test_support/secure_qr_fixture");

test("parse reads the fields, the last four, the photo and the signature (V2 and the first version)", () => {
  for (const version of ["V2", ""]) {
    const p = secureQr.parse(buildQr({ version }));
    assert.strictEqual(p.version, version || "V1");
    assert.strictEqual(p.aadhaar_last4, LAST4);
    assert.strictEqual(p.fields.name, "Balaji R");
    assert.strictEqual(p.signature.length, 256);
    assert.ok(p.photo && p.photo.equals(PHOTO), "the photo is cut out exactly");
    const d = secureQr.demographicsOf(p);
    assert.strictEqual(d.date_of_birth, "1995-06-05");
    assert.match(d.address, /21\/18, Mgr Street, Near Temple/);
    assert.ok(!/4321/.test(JSON.stringify(d)), "mobile digits are not demographics");
  }
});

test("only UIDAI's key verifies it, and a single changed byte fails", () => {
  const keys = [stranger.publicKey, uidai.publicKey];
  assert.strictEqual(secureQr.verifySignature(secureQr.parse(buildQr()), keys), 1);
  assert.strictEqual(secureQr.verifySignature(secureQr.parse(buildQr({ key: stranger.privateKey })), [uidai.publicKey]), -1);
  assert.strictEqual(secureQr.verifySignature(secureQr.parse(buildQr({ tamper: true })), keys), -1);
});

test("the old unsigned XML QR and random text are refused with a reason", () => {
  assert.throws(() => secureQr.parse('<?xml version="1.0"?><PrintLetterBarcodeData uid="1"/>'), /old Aadhaar QR/);
  assert.throws(() => secureQr.parse("hello"), /not an Aadhaar Secure QR/);
});

test("the JPEG 2000 photo becomes a PNG that a browser can show", async () => {
  const uri = await jp2ToPngDataUri(PHOTO);
  assert.match(uri, /^data:image\/png;base64,/);
  assert.strictEqual(await jp2ToPngDataUri(Buffer.from("nope")), null);
});

/* ------------------------------------------------------------- the usecase */
const fakeRepo = (existing = null) => {
  const created = [];
  const updates = [];
  return {
    created,
    updates,
    async createVerification(row) {
      created.push(row);
      return 91;
    },
    async findByFingerprint() {
      return existing;
    },
    async updateVerification(id, expected, patch) {
      updates.push({ id, expected, patch });
      return 1;
    },
  };
};
const qrDeps = { getKeys: async () => [{ name: "uidai_test.cer", key: uidai.publicKey }], toPng: async () => "data:image/png;base64,AAA" };

test("a genuine QR matching the number ends as a VERIFIED session and a create decision, like DigiLocker", async () => {
  const repo = fakeRepo();
  const uc = createUsecase(repo, null, qrDeps);
  const out = await uc.verifyQr({ aadhaar_number: AADHAAR, consent_given: true, qr_data: buildQr() }, { actorEmployeeId: 5 });
  assert.strictEqual(out.next_action, "create");
  assert.strictEqual(out.verification_id, 91);
  assert.strictEqual(out.aadhaar_last4, LAST4);
  assert.strictEqual(out.qr_photo, "data:image/png;base64,AAA");
  assert.strictEqual(out.suggested_employee_fields.employee_name, "Balaji R");
  const row = repo.created[0];
  assert.strictEqual(row.status, "verified");
  assert.strictEqual(row.provider, "uidai_secure_qr");
  assert.strictEqual(row.target_employee_id, null);
  assert.ok(row.aadhaar_ciphertext, "the number is held for the create to consume");
  assert.ok(!JSON.stringify(row).includes(AADHAAR), "the number is never stored in the clear");
  assert.ok(!String(row.provider_reference_id).startsWith(LAST4), "the reference keeps only the timestamp");
});

test("an existing employee's session is bound to that employee", async () => {
  const repo = fakeRepo();
  await createUsecase(repo, null, qrDeps).verifyQr(
    { aadhaar_number: AADHAAR, consent_given: true, qr_data: buildQr() },
    { targetEmployeeId: 412 }
  );
  assert.strictEqual(repo.created[0].target_employee_id, 412);
});

test("someone who already holds this Aadhaar gets the rejoin answer and the ciphertext is dropped", async () => {
  const repo = fakeRepo({ employee_id: 412, employee_status: 0 });
  const out = await createUsecase(repo, null, qrDeps).verifyQr({ aadhaar_number: AADHAAR, consent_given: true, qr_data: buildQr() });
  assert.strictEqual(out.next_action, "rejoin");
  assert.strictEqual(out.employee_id, 412);
  assert.strictEqual(repo.updates[0].patch.aadhaar_ciphertext, null);
});

test("refused before anything is written: no consent, a forged QR, a different Aadhaar, no keys", async () => {
  const repo = fakeRepo();
  const uc = createUsecase(repo, null, qrDeps);
  await assert.rejects(() => uc.verifyQr({ aadhaar_number: AADHAAR, consent_given: false, qr_data: buildQr() }), /consent/);
  await assert.rejects(
    () => uc.verifyQr({ aadhaar_number: AADHAAR, consent_given: true, qr_data: buildQr({ key: stranger.privateKey }) }),
    /not signed by UIDAI/
  );
  await assert.rejects(
    () => uc.verifyQr({ aadhaar_number: AADHAAR, consent_given: true, qr_data: buildQr({ last4: "9999" }) }),
    /ends 9999/
  );
  const noKeys = createUsecase(repo, null, { getKeys: async () => [], toPng: async () => null });
  await assert.rejects(() => noKeys.verifyQr({ aadhaar_number: AADHAAR, consent_given: true, qr_data: buildQr() }), (e) => e.httpCode === 503);
  assert.strictEqual(repo.created.length, 0);
});

test("attaching a QR-verified Aadhaar hands back what REPLACES the typed details; other paths replace nothing", async () => {
  const verification = (provider) => ({
    verification_id: 5,
    status: "verified",
    provider,
    target_employee_id: null,
    expires_at: new Date(Date.now() + 60000),
    consent_given: 1,
    aadhaar_fingerprint: "f",
    aadhaar_last4: LAST4,
    aadhaar_ciphertext: Buffer.from("c"),
    aadhaar_iv: Buffer.from("i"),
    aadhaar_auth_tag: Buffer.from("t"),
    key_version: 1,
    verified_at: new Date(),
    demographics_json: JSON.stringify({
      name: "Balaji R",
      date_of_birth: "1995-06-05",
      gender: "M",
      address: "21/18, Mgr Street, Chennai, 600053",
      care_of: "S/O: Raja",
    }),
  });
  const repoFor = (provider) => ({
    lockVerificationForUse: async () => verification(provider),
    findByFingerprint: async () => null,
    createIdentity: async () => {},
    consumeVerification: async () => 1,
  });
  const qr = await createUsecase(repoFor("uidai_secure_qr"), null, qrDeps).attachToEmployee({}, 5, 77);
  assert.deepStrictEqual(qr.authoritative_fields, {
    dob: "1995-06-05",
    gender: "M",
    permanent_address: "21/18, Mgr Street, Chennai, 600053",
    father_name: "Raja",
  });
  const manual = await createUsecase(repoFor("manual_hr"), null, qrDeps).attachToEmployee({}, 5, 77);
  assert.deepStrictEqual(manual.authoritative_fields, {});
});
