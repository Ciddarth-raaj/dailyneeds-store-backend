const { verhoeffValid } = require("../services/aadhaar_crypto");

/**
 * DOES THIS OCR TEXT READ LIKE AN AADHAAR CARD?
 *
 * Two things must both be present:
 *
 *   1. An Aadhaar number - 12 digits printed 4 4 4, not starting 0 or 1,
 *      with a valid Verhoeff check digit - or a MASKED one (XXXX XXXX 1234).
 *      A 16-digit VID is not mistaken for one.
 *   2. Wording that Aadhaar cards carry: Government of India, Unique
 *      Identification Authority, Aadhaar, DOB / Year of Birth, Male /
 *      Female, Enrolment, VID.
 *
 * A random photo or document meets neither; a bill or bank card with a long
 * number fails the check digit or has none of the wording.
 *
 * Returns `{ ok, last4, masked }`.
 */
const KEYWORDS = [
  /government\s+of\s+india/i,
  /unique\s+identification/i,
  /\baadhaa?r\b/i,
  /\buidai\b/i,
  /\bd\.?o\.?b\b/i,
  /year\s+of\s+birth/i,
  /\b(fe)?male\b/i,
  /\benrol?ment\b/i,
  /\bvid\b/i,
];

function normaliseDigits(text) {
  // Common OCR confusions, only inside runs that already contain a digit.
  return String(text || "").replace(/[0-9OoIlSB]{1,4}(?:[ \t]*[0-9OoIlSB]{1,4})*/g, (run) =>
    /\d/.test(run) ? run.replace(/[Oo]/g, "0").replace(/[Il]/g, "1").replace(/S/g, "5").replace(/B/g, "8") : run
  );
}

function aadhaarNumbersIn(text) {
  const fixed = normaliseDigits(text);
  const found = [];
  const re = /(^|[^\d])(\d{4})[ \t]?(\d{4})[ \t]?(\d{4})(?![ \t]?\d)/g;
  let m;
  while ((m = re.exec(fixed)) !== null) {
    const start = m.index + m[1].length;
    const tail = /\d[ \t]?$/.test(fixed.slice(Math.max(0, start - 2), start));
    const digits = m[2] + m[3] + m[4];
    if (!tail && /^[2-9]/.test(digits) && verhoeffValid(digits) && !found.includes(digits)) found.push(digits);
    re.lastIndex = start + 4;
  }
  return found;
}

function maskedLast4In(text) {
  const m = String(text || "").match(/[xX*]{4}[ \t]?[xX*]{4}[ \t]?(\d{4})(?![ \t]?\d)/);
  return m ? m[1] : null;
}

function judgeAadhaarText(text) {
  const keyword = KEYWORDS.some((re) => re.test(String(text || "")));
  const numbers = aadhaarNumbersIn(text);
  if (numbers.length && keyword) return { ok: true, last4: numbers[0].slice(-4), masked: false };
  const masked = maskedLast4In(text);
  if (masked && keyword) return { ok: true, last4: masked, masked: true };
  return { ok: false, last4: null, masked: false };
}

module.exports = { judgeAadhaarText, aadhaarNumbersIn, maskedLast4In };
