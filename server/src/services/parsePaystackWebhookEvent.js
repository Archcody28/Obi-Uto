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
    return validateEvent(parsed);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Paystack webhook payload must be a JSON object.");
  }
  return validateEvent(body);
}

function validateEvent(event) {
  if (typeof event.event !== "string" || event.event.length === 0) {
    throw new Error("Paystack webhook event name is required.");
  }
  if (event.event === "charge.success") {
    const data = event.data;
    if (
      !data || typeof data !== "object" || Array.isArray(data) ||
      typeof data.reference !== "string" || data.reference.length === 0 ||
      typeof data.status !== "string" ||
      typeof data.currency !== "string" || data.currency.length !== 3 ||
      !Number.isSafeInteger(data.amount) || data.amount <= 0
    ) {
      throw new Error("Paystack charge.success payload is incomplete.");
    }
  }
  return event;
}

module.exports = parsePaystackWebhookEvent;
