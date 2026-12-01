const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const nodeCrypto = require("crypto");

/**
 * An Aadhaar Secure QR built exactly to UIDAI's layout, signed with a TEST
 * key pair - for tests only. `uidai` stands in for UIDAI; `stranger` for a
 * forger.
 */
const uidai = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PHOTO = fs.readFileSync(path.join(__dirname, "fixtures", "aadhaar_qr_photo.jp2"));
const AADHAAR = "234567890124"; // passes Verhoeff
const LAST4 = AADHAAR.slice(-4);

function buildQr({ version = "V2", last4 = LAST4, key = uidai.privateKey, tamper = false, indicator = "3" } = {}) {
  const text = [
    ...(version ? [version] : []),
    indicator,
    `${last4}20240101120000123`,
    "Balaji R",
    "05-06-1995",
    "M",
    "S/O: Raja",
    "Chennai",
    "Near Temple",
    "21/18",
    "Mgr Street",
    "600053",
    "Ambattur",
    "Tamil Nadu",
    "Mgr Street",
    "Ambattur",
    "Chennai",
    ...(version ? ["4321"] : []),
  ];
  const body = Buffer.concat([
    ...text.map((t) => Buffer.concat([Buffer.from(t, "latin1"), Buffer.from([255])])),
    PHOTO,
    Buffer.alloc(indicator === "3" ? 64 : indicator === "0" ? 0 : 32, 7),
  ]);
  const signature = nodeCrypto.sign("sha256", body, key);
  const signed = Buffer.concat([body, signature]);
  if (tamper) signed[text[0].length + 5] ^= 1;
  const gz = zlib.gzipSync(signed);
  return BigInt(`0x${gz.toString("hex")}`).toString(10);
}

module.exports = { uidai, stranger, PHOTO, AADHAAR, LAST4, buildQr };
