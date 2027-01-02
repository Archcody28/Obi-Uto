/**
 * Decode the exact raw JSON bytes received from Paystack after signature
 * verification. Express raw middleware supplies a Buffer, not a parsed object.
 */
function parsePaystackWebhookEvent(body) {
  if (Buffer.isBuffer(body)) {
    const parsed = JSON.parse(body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Paystack webhook payload must be a JSON object.");
    }
    return parsed;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Paystack webhook payload must be a JSON object.");
  }
  return body;
}

module.exports = parsePaystackWebhookEvent;
