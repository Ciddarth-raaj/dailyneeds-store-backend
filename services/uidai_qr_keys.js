const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const logger = require("../utils/logger");
const { publicKeyFrom } = require("../utils/aadhaar_secure_qr");

/**
 * UIDAI'S PUBLIC KEYS for checking the Aadhaar Secure QR signature.
 *
 * UIDAI publishes them as certificates on its Data and Downloads page
 * (uidai.gov.in -> Data and Downloads -> "Validating the digital signature of
 * Aadhaar Paperless Offline e-KYC and Secure QR Code"). Every one is used,
 * EXPIRED ONES INCLUDED, on purpose: a card printed in 2021 was signed with
 * the 2021 key and its QR never changes, so that key is still the only one
 * that can confirm it.
 *
 * WHERE THEY COME FROM, in order:
 *   1. `config/uidai_qr_certs/` - any .cer / .pem / .crt placed there. Put
 *      them there to pin them, or if the server cannot reach UIDAI.
 *   2. Downloaded from UIDAI over HTTPS on first use, and cached in the
 *      system temp directory so a restart does not download them again.
 *
 * If neither yields a key, QR verification refuses rather than guessing.
 */
const UIDAI_BASE = "https://backend.uidai.gov.in/get/files/media/document/2026-07/";
const UIDAI_CERTS = [
  "uidai_offline_publickey_2026.cer",
  "uidai_offline_publickey_17022026.cer",
  "uidai_offline_publickey_26022021.cer",
  "uidai_offline_publickey_29032019.cer",
  "uidai_offline_publickey_26022019.cer",
  "uidai_prod_cdup.cer",
];
const LOCAL_DIR = path.join(__dirname, "..", "config", "uidai_qr_certs");
const CACHE_DIR = path.join(os.tmpdir(), "uidai_qr_certs");

const log = (level, code, description, ref = {}) =>
  logger.Log({ level, component: "SERVICE.UIDAI_QR_KEYS", code: `SERVICE.UIDAI_QR_KEYS.${code}`, description, category: "", ref });

function download(url, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
  });
}

function readDir(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /\.(cer|pem|crt)$/i.test(f))
      .map((f) => ({ name: f, material: fs.readFileSync(path.join(dir, f)) }));
  } catch (err) {
    return [];
  }
}

function toKeys(entries) {
  const keys = [];
  for (const e of entries) {
    try {
      keys.push({ name: e.name, key: publicKeyFrom(e.material) });
    } catch (err) {
      log(logger.LEVEL.ERROR, "BAD-CERT", `${e.name} is not a usable certificate: ${err.message}`);
    }
  }
  return keys;
}

let loading = null;

async function load() {
  const local = toKeys(readDir(LOCAL_DIR));
  if (local.length) return local;

  const cached = toKeys(readDir(CACHE_DIR));
  if (cached.length) return cached;

  const fetched = [];
  for (const name of UIDAI_CERTS) {
    try {
      const material = await download(UIDAI_BASE + name);
      fetched.push({ name, material });
      try {
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        fs.writeFileSync(path.join(CACHE_DIR, name), material);
      } catch (err) {
        // a cache that cannot be written only costs a download next restart
      }
    } catch (err) {
      log(logger.LEVEL.ERROR, "DOWNLOAD", `could not download ${name} from UIDAI: ${err.message}`);
    }
  }
  return toKeys(fetched);
}

/** `[{ name, key }]`. Loaded once; a load that found nothing is retried next time. */
async function getKeys() {
  if (!loading) loading = load();
  const keys = await loading;
  if (!keys.length) loading = null;
  return keys;
}

module.exports = { getKeys, UIDAI_CERTS, LOCAL_DIR };
