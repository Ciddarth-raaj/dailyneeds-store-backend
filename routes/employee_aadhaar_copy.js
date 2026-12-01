const express = require("express");
const fs = require("fs");
const os = require("os");
const formidable = require("formidable");
const P = require("../constants/hr_permissions");
const { MAX_BYTES } = require("../usecase/employee_aadhaar_copy");

/**
 * THE AADHAAR COPY.
 *
 *   GET  /hr/employee/:employee_id/aadhaar-copy      on file? (view_employees)
 *   GET  /hr/employee/:employee_id/aadhaar-copy/file the image itself (view_employee_sensitive), never cached
 *   POST /hr/employee/:employee_id/aadhaar-copy      upload, multipart `file` (employee_create OR employee_edit)
 *   POST /hr/aadhaar-copy/check                      is it an Aadhaar? stores nothing (employee_create OR employee_edit)
 *
 * EVERY UPLOAD MUST BE AN AADHAAR - see the usecase.
 * Every route is behind the employee branch scope. Upload accepts
 * `employee_create` as well as `employee_edit` because Add Employee uploads
 * the copy straight after the create, and a store manager who may create an
 * employee must be able to finish doing so.
 */
class EmployeeAadhaarCopyRoutes {
  constructor(usecase, permissions, branchScope) {
    if (!permissions || !branchScope) {
      throw new Error("routes/employee_aadhaar_copy: permissions and branch scope are required");
    }
    this.usecase = usecase;
    this.permissions = permissions;
    this.branchScope = branchScope;
    this.router = express.Router();
    this.setupRoutes();
  }

  _fail(res, err) {
    if (err && err.httpCode) {
      res.json({ code: err.httpCode, msg: err.message });
      return;
    }
    console.log(err);
    res.json({ code: 500, msg: "An error occurred !" });
  }

  _actor(req) {
    const id = req.auth && req.auth.employeeId;
    return Number.isInteger(Number(id)) && Number(id) > 0 ? Number(id) : null;
  }

  _readUpload(req) {
    return new Promise((resolve, reject) => {
      const form = new formidable.IncomingForm();
      form.multiples = false;
      form.maxFileSize = MAX_BYTES;
      form.uploadDir = os.tmpdir();
      form.parse(req, (err, fields, files) => {
        const fail = (msg) => {
          const e = new Error(msg);
          e.httpCode = 422;
          reject(e);
        };
        if (err) {
          fail(/maxFileSize/i.test(String(err.message)) ? "The file is larger than 10 MB." : "The upload could not be read.");
          return;
        }
        const list = Object.values(files || {}).flat().filter(Boolean);
        if (list.length !== 1) {
          for (const f of list) if (f && f.path) fs.unlink(f.path, () => {});
          fail("Upload exactly one file.");
          return;
        }
        resolve({ path: list[0].path, size: list[0].size || 0 });
      });
    });
  }

  setupRoutes() {
    const router = this.router;
    const id = (req) => Number(req.params.employee_id);
    const scope = this.branchScope.requireEmployeeInScope();

    // CHECK ONLY: is this file an Aadhaar? Nothing is stored and no employee
    // is named - Add Employee asks before the employee exists.
    router.post(
      "/aadhaar-copy/check",
      this.permissions.require(P.EMPLOYEE_CREATE, P.EMPLOYEE_EDIT),
      async (req, res) => {
        let file = null;
        try {
          file = await this._readUpload(req);
          res.json({ code: 200, ...(await this.usecase.checkOnly(file)) });
        } catch (err) {
          this._fail(res, err);
        } finally {
          if (file && file.path) fs.unlink(file.path, () => {});
        }
        res.end();
      }
    );

    router.get(
      "/employee/:employee_id/aadhaar-copy",
      this.permissions.require(P.VIEW_EMPLOYEES),
      scope,
      async (req, res) => {
        try {
          res.json({ code: 200, ...(await this.usecase.status(id(req))) });
        } catch (err) {
          this._fail(res, err);
        }
        res.end();
      }
    );

    // THE COPY ITSELF, straight from the database. No URL to it exists
    // anywhere, and the browser is told not to keep it.
    router.get(
      "/employee/:employee_id/aadhaar-copy/file",
      this.permissions.require(P.VIEW_EMPLOYEE_SENSITIVE),
      scope,
      async (req, res) => {
        try {
          const { contentType, buffer } = await this.usecase.file(id(req));
          res.setHeader("Content-Type", contentType || "image/jpeg");
          res.setHeader("Content-Length", buffer.length);
          res.setHeader("Cache-Control", "no-store, private");
          res.setHeader("Content-Disposition", `inline; filename="aadhaar-copy-${id(req)}.jpg"`);
          res.end(buffer);
        } catch (err) {
          this._fail(res, err);
          res.end();
        }
      }
    );

    router.post(
      "/employee/:employee_id/aadhaar-copy",
      this.permissions.require(P.EMPLOYEE_CREATE, P.EMPLOYEE_EDIT),
      scope,
      async (req, res) => {
        let file = null;
        try {
          file = await this._readUpload(req);
          const status = await this.usecase.upload(id(req), file, { actorEmployeeId: this._actor(req) });
          res.json({ code: 200, ...status });
        } catch (err) {
          this._fail(res, err);
        } finally {
          if (file && file.path) fs.unlink(file.path, () => {});
        }
        res.end();
      }
    );
  }

  getRouter() {
    return this.router;
  }
}

module.exports = (usecase, permissions, branchScope) =>
  new EmployeeAadhaarCopyRoutes(usecase, permissions, branchScope);
module.exports.EmployeeAadhaarCopyRoutes = EmployeeAadhaarCopyRoutes;
