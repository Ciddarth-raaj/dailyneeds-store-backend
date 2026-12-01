const path = require("path");
const Jimp = require("jimp");
const {
  BarcodeFormat,
  BinaryBitmap,
  DecodeHintType,
  HybridBinarizer,
  MultiFormatReader,
  RGBLuminanceSource,
} = require("@zxing/library");
const secureQr = require("../utils/aadhaar_secure_qr");
const { judgeAadhaarText } = require("../utils/aadhaar_card_text");

/**
 * IS THIS UPLOAD ACTUALLY AN AADHAAR CARD?
 *
 * Run on the server against every Aadhaar copy, so a screen cannot be
 * talked out of it. Two independent ways to say yes, strongest first:
 *
 *   secure_qr  the image carries an Aadhaar Secure QR whose UIDAI signature
 *              verifies. Proof, not resemblance. A QR that decodes but does
 *              NOT verify is a refusal: that is an altered card.
 *   ocr        the printed text reads as an Aadhaar - a checksummed number
 *              (or a masked one) together with the card's own wording. See
 *              `utils/aadhaar_card_text.js`. Tried upright and turned, since
 *              phone photos arrive sideways.
 *
 * Everything runs here, offline: ZXing for the QR, tesseract.js with its
 * English model bundled as a package (no CDN, no per-use charge).
 *
 * Returns `{ ok, method, last4, reason, text, qr }`. `text` is what OCR read
 * (so the screen can fill the number and details without running OCR on a
 * phone) and `qr` the Secure QR's own text when one was read and verified.
 */
const MAX_EDGE = 2000;

function luminance(image) {
  const { width, height, data } = image.bitmap;
  const lum = new Uint8ClampedArray(width * height);
  for (let i = 0, p = 0; p < lum.length; i += 4, p += 1) {
    lum[p] = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
  }
  return new RGBLuminanceSource(lum, width, height);
}

function decodeQr(image) {
  const reader = new MultiFormatReader();
  const hints = new Map();
  hints.set(DecodeHintType.TRY_HARDER, true);
  hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE]);
  reader.setHints(hints);
  for (const edge of [null, 1200, 800]) {
    try {
      const img = edge ? image.clone().scaleToFit(edge, edge) : image;
      return reader.decodeWithState(new BinaryBitmap(new HybridBinarizer(luminance(img)))).getText();
    } catch (err) {
      // not found at this size; try the next
    }
  }
  return null;
}

let ocrWorker = null;
async function ocr(buffer) {
  if (!ocrWorker) {
    const { createWorker } = require("tesseract.js");
    ocrWorker = createWorker("eng", 1, {
      langPath: path.dirname(require.resolve("@tesseract.js-data/eng/4.0.0/eng.traineddata.gz")),
      cacheMethod: "none",
      gzip: true,
    }).catch((err) => {
      ocrWorker = null;
      throw err;
    });
  }
  const worker = await ocrWorker;
  const { data } = await worker.recognize(buffer);
  return data.text || "";
}

class AadhaarDocumentCheck {
  /** `getKeys` - UIDAI's public keys, as `services/uidai_qr_keys.js` provides. */
  constructor({ getKeys, readText = ocr } = {}) {
    this.getKeys = getKeys;
    this.readText = readText;
  }

  async check(filePath) {
    let image;
    try {
      image = await Jimp.read(filePath);
    } catch (err) {
      return { ok: false, method: null, last4: null, reason: "unreadable" };
    }
    if (Math.max(image.bitmap.width, image.bitmap.height) > MAX_EDGE) image.scaleToFit(MAX_EDGE, MAX_EDGE);

    // 1. The Secure QR, if the photo shows it.
    const qrText = decodeQr(image);
    if (qrText) {
      let parsed = null;
      try {
        parsed = secureQr.parse(qrText);
      } catch (err) {
        parsed = null; // some other QR on the page; fall through to the text
      }
      if (parsed) {
        const keys = this.getKeys ? await this.getKeys().catch(() => []) : [];
        if (keys.length) {
          if (secureQr.verifySignature(parsed, keys.map((k) => k.key)) >= 0) {
            // Proven by the QR. One OCR pass as well, for the full number,
            // which the QR does not carry.
            const buffer = await image.getBufferAsync(Jimp.MIME_PNG);
            const text = await this.readText(buffer).catch(() => "");
            return { ok: true, method: "secure_qr", last4: parsed.aadhaar_last4, reason: null, text, qr: qrText };
          }
          return { ok: false, method: "secure_qr", last4: null, reason: "qr_not_genuine" };
        }
        // No keys to check it with: the text below still has to pass.
      }
    }

    // 2. The printed text, upright then turned.
    for (const turn of [0, 90, 270, 180]) {
      const img = turn ? image.clone().rotate(turn) : image;
      const buffer = await img.getBufferAsync(Jimp.MIME_PNG);
      const text = await this.readText(buffer);
      const verdict = judgeAadhaarText(text);
      if (verdict.ok) return { ok: true, method: "ocr", last4: verdict.last4, reason: null, text, qr: null };
    }
    return { ok: false, method: null, last4: null, reason: "not_aadhaar" };
  }
}

/** Stops the shared OCR worker (tests, and a clean shutdown). */
async function closeOcr() {
  if (!ocrWorker) return;
  const pending = ocrWorker;
  ocrWorker = null;
  try {
    await (await pending).terminate();
  } catch (err) {
    // already gone
  }
}

module.exports = (deps) => new AadhaarDocumentCheck(deps);
module.exports.closeOcr = closeOcr;
module.exports.AadhaarDocumentCheck = AadhaarDocumentCheck;
