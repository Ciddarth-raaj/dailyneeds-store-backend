const crypto = require("crypto");

/**
 * THE AADHAAR COPY - a scan or photo of the employee's Aadhaar card.
 *
 * COMPULSORY for every employee: Add Employee will not finish without one,
 * and the profile shows the employee as missing it until one is uploaded.
 *
 * IT MUST BE AN AADHAAR. Every upload is checked on the server before it is
 * stored - a genuine UIDAI Secure QR, or text that reads as an Aadhaar card
 * (see `services/aadhaar_document_check.js`) - and anything else is refused
 * with a reason. When the employee already has a VERIFIED Aadhaar, the copy's
 * last four digits must be the same, so nobody else's card can be filed.
 *
 * PRIVATE. The file is stored as a private S3 object under
 * `employee-aadhaar/<employee_id>/`, with a random name, and only its KEY is
 * recorded. Nobody is handed a permanent URL: `signedUrl` issues a link that
 * expires in five minutes, and the route that calls it requires
 * view_employee_sensitive. Whether a copy is on file - yes/no and when - is
 * not sensitive and is readable by anyone who can see the employee.
 */
const MAX_BYTES = 10 * 1024 * 1024;
const SIGNED_URL_SECONDS = 300;
// Images only: the content of a PDF (often a password-protected e-Aadhaar)
// cannot be checked, and an upload that cannot be checked is not accepted.
const ALLOWED = {
  "image/jpeg": "jpg",
  "image/png": "png",
};

/** What HR is told when the file is not an Aadhaar - specific enough to fix. */
const REFUSALS = {
  unreadable: "That image could not be read. Upload a JPG or PNG photo of the Aadhaar card.",
  qr_not_genuine:
    "The QR on this card is not signed by UIDAI, so the card may have been altered. Upload a genuine Aadhaar.",
  not_aadhaar:
    "This does not look like an Aadhaar card. Upload a clear photo or scan of the Aadhaar - the side with the 12-digit number, or the side with the QR - taken straight on, in good light, filling most of the picture.",
};

class AadhaarCopyError extends Error {
  constructor(message, httpCode = 422) {
    super(message);
    this.name = "AadhaarCopyError";
    this.httpCode = httpCode;
  }
}

class EmployeeAadhaarCopyUsecase {
  /**
   * @param repo     `repository/employee_aadhaar_copy`
   * @param storage  `{ uploadPrivateFile(path, key, contentType), getSignedReadUrl(key, seconds) }`
   * @param sniff    `(path) => Promise<{ mime } | undefined>` - the file's REAL type, from its bytes
   */
  /**
   * @param check  `{ check(path) => { ok, method, last4, reason } }` - is it an Aadhaar?
   * @param getVerifiedLast4  `(employeeId) => last4 | null` - the employee's verified Aadhaar, if any
   */
  constructor(repo, storage, sniff, { check = null, getVerifiedLast4 = null } = {}) {
    this.repo = repo;
    this.storage = storage;
    this.sniff = sniff;
    this.documentCheck = check;
    this.getVerifiedLast4 = getVerifiedLast4;
  }

  async status(employeeId) {
    const row = await this.repo.latest(employeeId);
    return row
      ? { on_file: true, uploaded_at: row.uploaded_at, content_type: row.content_type, aadhaar_last4: row.aadhaar_last4 || null }
      : { on_file: false, uploaded_at: null, content_type: null, aadhaar_last4: null };
  }

  /**
   * CHECK ONLY - is this file an acceptable Aadhaar copy? Nothing is stored.
   * Add Employee asks this the moment a file is chosen, because the employee
   * does not exist yet and a copy refused AFTER the create would leave a new
   * employee with no Aadhaar at all.
   */
  async checkOnly(file) {
    const { verdict } = await this._inspect(file);
    return { ok: true, method: verdict.method, last4: verdict.last4 };
  }

  /** Type, size, and is-it-an-Aadhaar. Throws an AadhaarCopyError saying what is wrong. */
  async _inspect(file) {
    if (!file || !file.path) throw new AadhaarCopyError("Choose the Aadhaar copy to upload.");
    if (!file.size) throw new AadhaarCopyError("The file is empty.");
    if (file.size > MAX_BYTES) throw new AadhaarCopyError("The file is larger than 10 MB.");
    // The type is read from the file's own bytes, not from its name or the
    // browser's claim, so a renamed file is not accepted as an image.
    const sniffed = await this.sniff(file.path);
    const mime = sniffed && sniffed.mime;
    const ext = ALLOWED[mime];
    if (!ext) throw new AadhaarCopyError("Upload a JPG or PNG photo or scan of the Aadhaar card.");

    let verdict = { ok: true, method: null, last4: null };
    if (this.documentCheck) {
      verdict = await this.documentCheck.check(file.path);
      if (!verdict.ok) throw new AadhaarCopyError(REFUSALS[verdict.reason] || REFUSALS.not_aadhaar);
    }
    return { mime, ext, verdict };
  }

  /** `file` is `{ path, size }` from the multipart parser. */
  async upload(employeeId, file, { actorEmployeeId = null } = {}) {
    const { mime, ext, verdict } = await this._inspect(file);
    if (this.getVerifiedLast4 && verdict.last4) {
      const verified = await this.getVerifiedLast4(Number(employeeId));
      if (verified && String(verified) !== String(verdict.last4)) {
        throw new AadhaarCopyError(
          `This Aadhaar ends ${verdict.last4}, but this employee's verified Aadhaar ends ${verified}. Upload the employee's own Aadhaar.`
        );
      }
    }

    const key = `employee-aadhaar/${Number(employeeId)}/${crypto.randomBytes(16).toString("hex")}.${ext}`;
    await this.storage.uploadPrivateFile(file.path, key, mime);
    await this.repo.insert({
      employeeId: Number(employeeId),
      s3Key: key,
      contentType: mime,
      fileSize: file.size,
      uploadedBy: actorEmployeeId,
      checkMethod: verdict.method,
      aadhaarLast4: verdict.last4,
    });
    return this.status(employeeId);
  }

  async signedUrl(employeeId) {
    const row = await this.repo.latest(employeeId);
    if (!row) throw new AadhaarCopyError("No Aadhaar copy is on file for this employee.", 404);
    const url = await this.storage.getSignedReadUrl(row.s3_key, SIGNED_URL_SECONDS);
    return { url, expires_in: SIGNED_URL_SECONDS, content_type: row.content_type };
  }
}

module.exports = (repo, storage, sniff, options) => new EmployeeAadhaarCopyUsecase(repo, storage, sniff, options);
module.exports.EmployeeAadhaarCopyUsecase = EmployeeAadhaarCopyUsecase;
module.exports.AadhaarCopyError = AadhaarCopyError;
module.exports.MAX_BYTES = MAX_BYTES;
