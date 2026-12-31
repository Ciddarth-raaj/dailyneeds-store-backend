const test = require("node:test");
const assert = require("node:assert");
const s3 = require("./s3");

// Offline: signing a link makes no request. The bucket (ap-south-1) refuses
// any link not signed with Signature Version 4 - "The authorization mechanism
// you have provided is not supported. Please use AWS4-HMAC-SHA256".
test("a private object's link is signed with SigV4, in the bucket's region, and expires", async () => {
  const url = new URL(await s3.getSignedReadUrl("employee-aadhaar/1/x.jpg", 300));
  assert.strictEqual(url.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.strictEqual((url.searchParams.get("X-Amz-Credential") || "").split("/")[2], "ap-south-1");
  assert.strictEqual(url.searchParams.get("X-Amz-Expires"), "300");
  assert.strictEqual(url.searchParams.get("response-content-disposition"), "inline");
  assert.ok(!url.searchParams.has("Signature"), "never the old SigV2 form");
});
