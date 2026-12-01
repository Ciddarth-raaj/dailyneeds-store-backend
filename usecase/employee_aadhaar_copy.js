const crypto = require("crypto");

/**
 * THE AADHAAR COPY - a scan or photo of the employee's Aadhaar card.
 *
 * COMPULSORY for every employee: Add Employee will not finish without one,
 * and the profile shows the employee as missing it until one is uploaded.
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
const ALLOWED = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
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
  constructor(repo, storage, sniff) {
    this.repo = repo;
    this.storage = storage;
    this.sniff = sniff;
  }

  async status(employeeId) {
    const row = await this.repo.latest(employeeId);
    return row
      ? { on_file: true, uploaded_at: row.uploaded_at, content_type: row.content_type }
      : { on_file: false, uploaded_at: null, content_type: null };
  }

  /** `file` is `{ path, size }` from the multipart parser. */
  async upload(employeeId, file, { actorEmployeeId = null } = {}) {
    if (!file || !file.path) throw new AadhaarCopyError("Choose the Aadhaar copy to upload.");
    if (!file.size) throw new AadhaarCopyError("The file is empty.");
    if (file.size > MAX_BYTES) throw new AadhaarCopyError("The file is larger than 10 MB.");
    // The type is read from the file's own bytes, not from its name or the
    // browser's claim, so a renamed file is not accepted as an image.
    const sniffed = await this.sniff(file.path);
    const mime = sniffed && sniffed.mime;
    const ext = ALLOWED[mime];
    if (!ext) throw new AadhaarCopyError("Upload a photo (JPG, PNG, WEBP) or a PDF of the Aadhaar card.");

    const key = `employee-aadhaar/${Number(employeeId)}/${crypto.randomBytes(16).toString("hex")}.${ext}`;
    await this.storage.uploadPrivateFile(file.path, key, mime);
    await this.repo.insert({
      employeeId: Number(employeeId),
      s3Key: key,
      contentType: mime,
      fileSize: file.size,
      uploadedBy: actorEmployeeId,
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

module.exports = (repo, storage, sniff) => new EmployeeAadhaarCopyUsecase(repo, storage, sniff);
module.exports.EmployeeAadhaarCopyUsecase = EmployeeAadhaarCopyUsecase;
module.exports.AadhaarCopyError = AadhaarCopyError;
module.exports.MAX_BYTES = MAX_BYTES;
