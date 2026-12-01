const zlib = require("zlib");
const nodeCrypto = require("crypto");

/**
 * THE AADHAAR SECURE QR - decode it, and prove UIDAI signed it.
 *
 * The large QR printed on every Aadhaar letter, e-Aadhaar PDF, PVC card and
 * mAadhaar screen since 2019 holds ONE decimal number. That number, as
 * big-endian bytes, is GZip-compressed data:
 *
 *   [V2 | V3 ...]  version marker (absent on the first version)
 *   fields         Latin-1 text, each ended by the byte 255:
 *                    email/mobile indicator, reference id, name, dob,
 *                    gender, care of, district, landmark, house, location,
 *                    pincode, post office, state, street, sub-district, vtc
 *                    (+ last 4 of mobile from V2)
 *   photo          JPEG 2000
 *   hashes         SHA-256 of mobile and/or email, 32 bytes each, per the
 *                  indicator (0 none, 1 email, 2 mobile, 3 both)
 *   signature      the LAST 256 bytes: RSA-2048 SHA-256 over everything before
 *
 * WHAT IT PROVES: the data and the photo are exactly what UIDAI issued. It
 * does NOT prove the person holding the card is the person on it - that is
 * what the photo is for, and why a human must confirm it matches.
 *
 * WHAT IT DOES NOT CARRY: the Aadhaar number. The reference id starts with
 * its last four digits, followed by a timestamp; that is all.
 *
 * The very first Aadhaar QR (before 2018) was plain, unsigned XML. It proves
 * nothing and is refused.
 */

const SIGNATURE_BYTES = 256;
const DELIMITER = 255;

const BASE_FIELDS = [
  "email_mobile_indicator",
  "reference_id",
  "name",
  "dob",
  "gender",
  "care_of",
  "district",
  "landmark",
  "house",
  "location",
  "pincode",
  "post_office",
  "state",
  "street",
  "sub_district",
  "vtc",
];

class SecureQrError extends Error {
  constructor(message) {
    super(message);
    this.name = "SecureQrError";
    this.httpCode = 422;
  }
}

/** The QR's decimal text -> its raw bytes. */
function decimalToBytes(text) {
  const digits = String(text || "").trim();
  if (!/^\d{100,}$/.test(digits)) {
    if (/^\s*</.test(digits)) {
      throw new SecureQrError(
        "This is the old Aadhaar QR, which is not signed and cannot be verified. Use the large QR on a newer Aadhaar letter, e-Aadhaar or PVC card, or upload the Aadhaar copy instead."
      );
    }
    throw new SecureQrError("This is not an Aadhaar Secure QR. Scan the large QR code on the Aadhaar.");
  }
  let hex = BigInt(digits).toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  return Buffer.from(hex, "hex");
}

function decompress(bytes) {
  for (const fn of [zlib.gunzipSync, zlib.inflateSync, zlib.inflateRawSync]) {
    try {
      return fn(bytes);
    } catch (err) {
      // try the next framing
    }
  }
  throw new SecureQrError("The QR could not be read as an Aadhaar Secure QR. Scan it again.");
}

/** Where the JPEG 2000 photo starts: a JP2 box or a raw codestream. */
function photoStart(data, from) {
  const jp2 = Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20]);
  const j2k = Buffer.from([0xff, 0x4f, 0xff, 0x51]);
  const a = data.indexOf(jp2, from);
  const b = data.indexOf(j2k, from);
  const found = [a, b].filter((i) => i >= 0);
  return found.length ? Math.min(...found) : -1;
}

/**
 * Decode a Secure QR. Throws a SecureQrError for anything that is not one.
 * The signature is NOT checked here - see `verifySignature`.
 */
function parse(qrText) {
  const data = decompress(decimalToBytes(qrText));
  if (data.length <= SIGNATURE_BYTES + 32) {
    throw new SecureQrError("The QR is incomplete. Scan it again.");
  }

  let cursor = 0;
  const readField = () => {
    const end = data.indexOf(DELIMITER, cursor);
    if (end < 0) throw new SecureQrError("The QR is incomplete. Scan it again.");
    const value = data.slice(cursor, end).toString("latin1");
    cursor = end + 1;
    return value;
  };

  let version = "V1";
  const first = readField();
  const fields = {};
  if (/^V\d+$/.test(first)) {
    version = first;
    fields[BASE_FIELDS[0]] = readField();
  } else {
    fields[BASE_FIELDS[0]] = first;
  }
  for (const name of BASE_FIELDS.slice(1)) fields[name] = readField();
  if (version !== "V1") fields.mobile_last4 = readField();

  const indicator = Number(fields.email_mobile_indicator);
  const hashBytes = indicator === 3 ? 64 : indicator === 1 || indicator === 2 ? 32 : 0;
  const signatureAt = data.length - SIGNATURE_BYTES;
  const photoEnd = signatureAt - hashBytes;

  // The text fields of a newer version may carry more than we name; the
  // photo is found by its own signature bytes rather than by counting.
  const start = photoStart(data, cursor);
  const photo = start >= 0 && start < photoEnd ? data.slice(start, photoEnd) : null;

  const reference = String(fields.reference_id || "");
  const last4 = reference.slice(0, 4);
  if (!/^\d{4}$/.test(last4)) throw new SecureQrError("The QR does not carry an Aadhaar reference. Scan it again.");

  return {
    version,
    fields,
    aadhaar_last4: last4,
    // The timestamp part only. The first four digits ARE part of the number.
    reference_timestamp: reference.slice(4),
    photo,
    signedData: data.slice(0, signatureAt),
    signature: data.slice(signatureAt),
  };
}

/**
 * Which of `publicKeys` signed it, as an index, or -1. A key that cannot be
 * used is skipped rather than allowed to throw.
 */
function verifySignature(parsed, publicKeys) {
  for (let i = 0; i < (publicKeys || []).length; i += 1) {
    try {
      if (nodeCrypto.verify("sha256", parsed.signedData, publicKeys[i], parsed.signature)) return i;
    } catch (err) {
      // next key
    }
  }
  return -1;
}

const clean = (v) => String(v || "").trim();

/** dd-mm-yyyy, dd/mm/yyyy or a bare year -> what the employee row stores. */
function isoDob(value) {
  const t = clean(value);
  const m = t.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  return null;
}

/**
 * The demographics, in the SAME shape the DigiLocker read produces, so the
 * rest of the Aadhaar flow - mapping, the verified name, the duplicate check
 * - does not know or care which way the Aadhaar was verified.
 */
function demographicsOf(parsed) {
  const f = parsed.fields;
  const address = [f.house, f.street, f.landmark, f.location, f.vtc, f.post_office, f.sub_district, f.district, f.state, f.pincode]
    .map(clean)
    .filter(Boolean)
    .filter((part, i, all) => all.indexOf(part) === i)
    .join(", ");
  const out = {
    name: clean(f.name) || null,
    date_of_birth: isoDob(f.dob),
    gender: clean(f.gender) || null,
    address: address || null,
  };
  if (clean(f.care_of)) out.care_of = clean(f.care_of);
  return out;
}

/** Turns certificate or key material (PEM text, or DER bytes) into a public key. */
function publicKeyFrom(material) {
  const buf = Buffer.isBuffer(material) ? material : Buffer.from(String(material));
  const text = buf.toString("latin1");
  if (/-----BEGIN [A-Z ]*-----/.test(text)) return nodeCrypto.createPublicKey(text);
  const b64 = buf.toString("base64").replace(/(.{64})/g, "$1\n");
  return nodeCrypto.createPublicKey(`-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`);
}

module.exports = {
  parse,
  verifySignature,
  demographicsOf,
  publicKeyFrom,
  SecureQrError,
  SIGNATURE_BYTES,
  DELIMITER,
  BASE_FIELDS,
};
