/**
 * WHAT A QR-VERIFIED AADHAAR OVERRIDES ON THE EMPLOYEE RECORD.
 *
 * The Secure QR's details are signed by UIDAI, so once an Aadhaar is verified
 * by its QR they REPLACE what was typed - a date of birth typed as
 * 2026-10-08 is corrected to the Aadhaar's own. (Other verification paths -
 * HR's manual approval, DigiLocker - still only fill what is blank.)
 *
 *   date of birth       the QR's, when it is a full date (a bare year is not)
 *   gender              M / F; the QR's T is stored as O
 *   permanent address   the QR's address
 *   father's name       from "S/O" or "D/O" only - "W/O" names a husband and
 *                       "C/O" a guardian, neither of which is a father
 *
 * The EMPLOYEE NAME is not replaced: the operational name is often written
 * differently ("SELVABHARATHY.S"), and the Aadhaar's is kept beside it as
 * `name_as_per_aadhaar`.
 *
 * Pure, so the live path and the one-time correction of employees already
 * verified share it exactly.
 */
const GENDER = { M: "M", MALE: "M", F: "F", FEMALE: "F", T: "O", TRANSGENDER: "O", O: "O", OTHER: "O" };

const clean = (v) => String(v === undefined || v === null ? "" : v).replace(/\s+/g, " ").trim();

function isoDob(value) {
  const t = clean(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  const m = t.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

function fatherFrom(careOf) {
  const m = clean(careOf).match(/^([SD])\s*\/\s*O\s*[:.]?\s*(.+)$/i);
  if (!m) return null;
  const name = clean(m[2]).replace(/[,.;:]+$/, "");
  return name.length >= 2 ? name.slice(0, 191) : null;
}

/** `demographics` (as stored on the verification) -> the employee columns it replaces. */
function qrAuthoritativeFields(demographics) {
  let d = demographics;
  if (typeof d === "string") {
    try {
      d = JSON.parse(d);
    } catch (err) {
      return {};
    }
  }
  if (!d || typeof d !== "object") return {};
  const out = {};
  const dob = isoDob(d.date_of_birth || d.dob);
  if (dob) out.dob = dob;
  const gender = GENDER[clean(d.gender).toUpperCase()];
  if (gender) out.gender = gender;
  const address = clean(d.address);
  if (address.length >= 5) out.permanent_address = address;
  const father = fatherFrom(d.care_of);
  if (father) out.father_name = father;
  return out;
}

module.exports = { qrAuthoritativeFields, fatherFrom };
