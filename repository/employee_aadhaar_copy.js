const { queryAsync } = require("../utils/batchInsert");

/**
 * `employee_aadhaar_copy` - INSERT ONLY. The newest row for an employee is
 * the copy on file; nothing is updated or deleted.
 */
class EmployeeAadhaarCopyRepository {
  constructor(db) {
    this.db = db;
  }

  async latest(employeeId) {
    const rows = await queryAsync(
      this.db,
      `SELECT employee_aadhaar_copy_id, employee_id, s3_key, content_type, file_size, uploaded_by,
              check_method, aadhaar_last4,
              DATE_FORMAT(uploaded_at, '%Y-%m-%d %H:%i:%s') AS uploaded_at
         FROM employee_aadhaar_copy
        WHERE employee_id = ?
        ORDER BY employee_aadhaar_copy_id DESC
        LIMIT 1`,
      [employeeId]
    );
    return rows && rows.length ? rows[0] : null;
  }

  /**
   * The newest copy's FILE - the bytes when stored here, or the S3 key of a
   * copy uploaded before copies moved into the database. Never part of
   * `latest`, so a status read does not drag a few hundred KB along.
   */
  async latestFile(employeeId) {
    const rows = await queryAsync(
      this.db,
      `SELECT employee_aadhaar_copy_id, content_type, file_data, s3_key
         FROM employee_aadhaar_copy
        WHERE employee_id = ?
        ORDER BY employee_aadhaar_copy_id DESC
        LIMIT 1`,
      [employeeId]
    );
    return rows && rows.length ? rows[0] : null;
  }

  async insert({ employeeId, s3Key = null, fileData = null, contentType, fileSize, uploadedBy, checkMethod = null, aadhaarLast4 = null }) {
    const result = await queryAsync(
      this.db,
      `INSERT INTO employee_aadhaar_copy
         (employee_id, s3_key, file_data, content_type, file_size, uploaded_by, check_method, aadhaar_last4)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [employeeId, s3Key, fileData, contentType, fileSize ?? null, uploadedBy ?? null, checkMethod, aadhaarLast4]
    );
    return result.insertId;
  }
}

module.exports = (db) => new EmployeeAadhaarCopyRepository(db);
module.exports.EmployeeAadhaarCopyRepository = EmployeeAadhaarCopyRepository;
