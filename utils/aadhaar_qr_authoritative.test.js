const test = require("node:test");
const assert = require("node:assert");
const { qrAuthoritativeFields, fatherFrom } = require("./aadhaar_qr_authoritative");

test("a QR-verified Aadhaar's DOB, gender, address and father replace what was typed", () => {
  assert.deepStrictEqual(
    qrAuthoritativeFields({
      name: "Test Person",
      date_of_birth: "2001-05-09",
      gender: "F",
      address: "12, Gandhi Street, Chennai, Tamil Nadu, 600053",
      care_of: "D/O: Ravi Kumar",
    }),
    {
      dob: "2001-05-09",
      gender: "F",
      permanent_address: "12, Gandhi Street, Chennai, Tamil Nadu, 600053",
      father_name: "Ravi Kumar",
    }
  );
});

test("the employee name is never replaced; a bare year is not a date; T is stored as O", () => {
  const out = qrAuthoritativeFields(JSON.stringify({ name: "X", date_of_birth: "1995", gender: "T" }));
  assert.deepStrictEqual(out, { gender: "O" });
});

test("a father only from S/O or D/O", () => {
  assert.strictEqual(fatherFrom("S/O Raja,"), "Raja");
  assert.strictEqual(fatherFrom("s / o: Raja Kumar"), "Raja Kumar");
  assert.strictEqual(fatherFrom("W/O Suresh"), null);
  assert.strictEqual(fatherFrom("C/O Uncle"), null);
  assert.strictEqual(fatherFrom(""), null);
});
