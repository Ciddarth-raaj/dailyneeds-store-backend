const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Jimp = require("jimp");
const { QRCodeWriter, BarcodeFormat, EncodeHintType } = require("@zxing/library");
const createCheck = require("./aadhaar_document_check");
const { judgeAadhaarText } = require("../utils/aadhaar_card_text");
const { uidai, stranger, buildQr } = require("../test_support/secure_qr_fixture");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aadhaar-check-"));
const keys = async () => [{ name: "test", key: uidai.publicKey }];

async function textImage(lines, file, { rotate = 0 } = {}) {
  const font = await Jimp.loadFont(Jimp.FONT_SANS_32_BLACK);
  const img = new Jimp(1000, 120 + lines.length * 60, 0xffffffff);
  lines.forEach((line, i) => img.print(font, 60, 60 + i * 60, line));
  if (rotate) img.rotate(rotate);
  const p = path.join(tmp, file);
  await img.writeAsync(p);
  return p;
}

async function qrImage(text, file) {
  const hints = new Map([[EncodeHintType.MARGIN, 4]]);
  const m = new QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0, hints);
  const scale = 4;
  const img = new Jimp(m.getWidth() * scale, m.getHeight() * scale, 0xffffffff);
  for (let y = 0; y < m.getHeight(); y += 1)
    for (let x = 0; x < m.getWidth(); x += 1)
      if (m.get(x, y)) img.scan(x * scale, y * scale, scale, scale, (px, py, idx) => img.bitmap.data.fill(0, idx, idx + 3));
  const p = path.join(tmp, file);
  await img.writeAsync(p);
  return p;
}

test("the text rule: a checksummed or masked number, AND the card's own wording", () => {
  assert.deepStrictEqual(judgeAadhaarText("Government of India\nDOB: 05/06/1995\n2345 6789 0124"), { ok: true, last4: "0124", masked: false });
  assert.deepStrictEqual(judgeAadhaarText("Unique Identification Authority of India\nXXXX XXXX 0124"), { ok: true, last4: "0124", masked: true });
  assert.strictEqual(judgeAadhaarText("2345 6789 0124").ok, false, "a number alone is not a card");
  assert.strictEqual(judgeAadhaarText("Government of India  Male  2345 6789 0125").ok, false, "a wrong check digit");
  assert.strictEqual(judgeAadhaarText("Electricity bill  Male  Account 2345 6789 0124 5566").ok, false, "a longer number is not one");
  assert.strictEqual(judgeAadhaarText("My holiday photo 2024").ok, false);
});

test("a photographed card passes by its printed text - upright or sideways", { timeout: 60000 }, async () => {
  const check = createCheck({ getKeys: async () => [] });
  const lines = ["GOVERNMENT OF INDIA", "BALAJI R", "DOB: 05/06/1995", "MALE", "2345 6789 0124"];
  for (const rotate of [0, 90]) {
    const verdict = await check.check(await textImage(lines, `card-${rotate}.png`, { rotate }));
    assert.strictEqual(verdict.ok, true);
    assert.strictEqual(verdict.method, "ocr");
    assert.strictEqual(verdict.last4, "0124");
    assert.match(verdict.text, /2345 6789 0124/, "what was read is handed back");
  }
});

test("anything else is refused", { timeout: 60000 }, async () => {
  const check = createCheck({ getKeys: async () => [] });
  const verdict = await check.check(await textImage(["INVOICE 4471", "TOTAL RS 1,250.00", "THANK YOU"], "junk.png"));
  assert.deepStrictEqual(verdict, { ok: false, method: null, last4: null, reason: "not_aadhaar" });
  const notAnImage = path.join(tmp, "not-an-image.png");
  fs.writeFileSync(notAnImage, "hello");
  assert.strictEqual((await check.check(notAnImage)).reason, "unreadable");
});

test("a genuine Secure QR in the image is proof; a forged one is refused outright", { timeout: 60000 }, async () => {
  const check = createCheck({ getKeys: keys });
  const qrText = buildQr();
  const genuine = await check.check(await qrImage(qrText, "qr.png"));
  assert.strictEqual(genuine.ok, true);
  assert.strictEqual(genuine.method, "secure_qr");
  assert.strictEqual(genuine.last4, "0124");
  assert.strictEqual(genuine.qr, qrText, "the QR read is handed back for step 2");
  const forged = await check.check(await qrImage(buildQr({ key: stranger.privateKey }), "forged.png"));
  assert.strictEqual(forged.ok, false);
  assert.strictEqual(forged.reason, "qr_not_genuine");
});

test.after(async () => {
  await createCheck.closeOcr();
  fs.rmSync(tmp, { recursive: true, force: true });
});
