const crypto = require("crypto");

/**
 * AES-256-GCM for the Google refresh token, the scheme of
 * services/aadhaar_crypto.js under its own key (GOOGLE_REVIEWS_TOKEN_KEY).
 * Nothing here logs, and no error carries the token or the key.
 */
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;

function encrypt(plain, key) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return { enc, iv, tag: cipher.getAuthTag() };
}

/** The plaintext, or null when the key is wrong or the row was altered. */
function decrypt({ enc, iv, tag }, key) {
  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(iv));
    decipher.setAuthTag(Buffer.from(tag));
    return Buffer.concat([decipher.update(Buffer.from(enc)), decipher.final()]).toString("utf8");
  } catch (err) {
    return null;
  }
}

const sha256 = (v) => crypto.createHash("sha256").update(String(v), "utf8").digest("hex");
const randomHex = (bytes) => crypto.randomBytes(bytes).toString("hex");

module.exports = { encrypt, decrypt, sha256, randomHex };
