const crypto = require("crypto");

const SIGNATURE_TOLERANCE_SECONDS = 300;

function safeHexEqual(expected, candidate) {
  if (!/^[0-9a-f]{128}$/.test(candidate || "")) return false;
  const received = Buffer.from(candidate, "hex");
  return received.length === expected.length && crypto.timingSafeEqual(expected, received);
}

function verifyPaystackWebhookSignature({
  rawBody,
  paystackSignature,
  legacySignature,
  signingSecrets = [],
  secretKey,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!Buffer.isBuffer(rawBody)) return false;

  // Once Paystack sends the modern signing-secret header, never fall back to
  // the deprecated header if modern verification fails.
  if (typeof paystackSignature === "string" && paystackSignature.length > 0) {
    let timestamp = null;
    const signatures = [];
    for (const part of paystackSignature.split(",")) {
      const separator = part.indexOf("=");
      if (separator < 0) continue;
      const key = part.slice(0, separator).trim();
      const value = part.slice(separator + 1).trim();
      if (key === "t") {
        if (timestamp !== null || !/^[0-9]+$/.test(value)) return false;
        timestamp = Number(value);
      } else if (key === "v1") {
        const colon = value.indexOf(":");
        if (colon > 0) signatures.push(value.slice(colon + 1));
      }
    }
    if (
      timestamp === null ||
      !Number.isSafeInteger(timestamp) ||
      Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS ||
      signatures.length === 0 ||
      !Array.isArray(signingSecrets) ||
      signingSecrets.length === 0
    ) return false;

    for (const secret of signingSecrets) {
      if (typeof secret !== "string" || secret.length === 0) continue;
      const expected = crypto.createHmac("sha512", secret)
        .update(`${timestamp}.`)
        .update(rawBody)
        .digest();
      for (const signature of signatures) {
        if (safeHexEqual(expected, signature)) return true;
      }
    }
    return false;
  }

  // Deprecated X-Paystack-Signature: HMAC-SHA512(raw body, secret key).
  if (typeof secretKey !== "string" || !secretKey || typeof legacySignature !== "string") {
    return false;
  }
  const expected = crypto.createHmac("sha512", secretKey).update(rawBody).digest();
  return safeHexEqual(expected, legacySignature);
}

module.exports = verifyPaystackWebhookSignature;
