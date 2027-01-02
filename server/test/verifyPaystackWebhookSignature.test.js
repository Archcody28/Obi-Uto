const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const verify = require("../src/services/verifyPaystackWebhookSignature");

const body = Buffer.from('{"event":"charge.success","data":{"reference":"ref","status":"success","amount":100}}');
const secret = "whsec_test_secret";
const now = 1760270400;

function modernHeader(signingSecret = secret, timestamp = now, kid = "whk_test") {
  const signature = crypto.createHmac("sha512", signingSecret)
    .update(`${timestamp}.`).update(body).digest("hex");
  return `t=${timestamp},v1=${kid}:${signature}`;
}

test("verifies modern Paystack-Signature against exact raw bytes", () => {
  assert.equal(verify({
    rawBody: body, paystackSignature: modernHeader(),
    signingSecrets: [secret], nowSeconds: now,
  }), true);
});

test("supports overlapping signing secrets during rotation", () => {
  assert.equal(verify({
    rawBody: body, paystackSignature: modernHeader("new_secret"),
    signingSecrets: ["old_secret", "new_secret"], nowSeconds: now,
  }), true);
});

test("rejects stale modern signatures", () => {
  assert.equal(verify({
    rawBody: body, paystackSignature: modernHeader(secret, now - 301),
    signingSecrets: [secret], nowSeconds: now,
  }), false);
});

test("does not fall back to legacy signature when modern header is present but invalid", () => {
  const legacy = crypto.createHmac("sha512", "legacy_key").update(body).digest("hex");
  assert.equal(verify({
    rawBody: body, paystackSignature: "t=1,v1=whk_bad:deadbeef",
    legacySignature: legacy, secretKey: "legacy_key",
    signingSecrets: [secret], nowSeconds: now,
  }), false);
});

test("verifies deprecated X-Paystack-Signature while migration is pending", () => {
  const signature = crypto.createHmac("sha512", "legacy_key").update(body).digest("hex");
  assert.equal(verify({
    rawBody: body, legacySignature: signature, secretKey: "legacy_key",
  }), true);
});

test("rejects malformed signatures and non-Buffer bodies", () => {
  assert.equal(verify({ rawBody: body, legacySignature: "xyz", secretKey: "key" }), false);
  assert.equal(verify({ rawBody: body.toString(), legacySignature: "0".repeat(128), secretKey: "key" }), false);
});
