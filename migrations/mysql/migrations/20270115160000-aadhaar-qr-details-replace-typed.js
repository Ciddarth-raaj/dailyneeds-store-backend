'use strict';

var dbm;
var type;
var seed;
var Promise;

exports.setup = function (options, seedLink) {
  dbm = options.dbmigrate;
  type = dbm.dataType;
  seed = seedLink;
  Promise = options.Promise;
};

// ONE-TIME: employees whose Aadhaar was ALREADY verified by its UIDAI-signed
// QR get the Aadhaar's date of birth, gender, permanent address and father's
// name in place of what was typed - the same rule the application applies
// from now on (utils/aadhaar_qr_authoritative.js). Only QR-verified
// Aadhaars; the employee name is not touched. No table is changed.
var { qrAuthoritativeFields } = require('../../../utils/aadhaar_qr_authoritative');

var COLUMNS = ['dob', 'gender', 'permanent_address', 'father_name'];

function query(db, sql, params) {
  return new Promise(function (resolve, reject) {
    db.all(sql, params, function (err, rows) {
      if (err) return reject(err);
      resolve(rows);
    });
  });
}

exports.up = function (db) {
  return query(
    db,
    'SELECT i.employee_id, v.demographics_json ' +
      'FROM employee_aadhaar_identity i ' +
      'INNER JOIN employee_aadhaar_verification v ON v.verification_id = i.verification_id ' +
      "WHERE v.provider = 'uidai_secure_qr'",
    []
  ).then(function (rows) {
    var updated = 0;
    return rows
      .reduce(function (chain, r) {
        var fields = qrAuthoritativeFields(r.demographics_json);
        var keys = COLUMNS.filter(function (k) {
          return fields[k];
        });
        if (!keys.length) return chain;
        return chain.then(function () {
          updated += 1;
          return query(
            db,
            'UPDATE new_employee SET ' +
              keys.map(function (k) { return '`' + k + '` = ?'; }).join(', ') +
              ' WHERE employee_id = ?',
            keys.map(function (k) { return fields[k]; }).concat([r.employee_id])
          );
        });
      }, Promise.resolve())
      .then(function () {
        console.log('aadhaar-qr-details-replace-typed: ' + updated + ' QR-verified employee(s) corrected');
      });
  });
};

// What was typed before is not kept, so there is nothing to put back.
exports.down = function () {
  return Promise.resolve();
};

exports._meta = {
  version: 1,
};
