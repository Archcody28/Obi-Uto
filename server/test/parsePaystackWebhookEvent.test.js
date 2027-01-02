const test = require("node:test");
const assert = require("node:assert/strict");
const parsePaystackWebhookEvent = require("../src/services/parsePaystackWebhookEvent");

test("parses Paystack JSON from the raw Buffer supplied by express.raw", () => {
  const raw = Buffer.from(JSON.stringify({
    event: "charge.success",
    data: { reference: "uto_test_123", status: "success", currency: "NGN", amount: 250000 },
  }));
  const event = parsePaystackWebhookEvent(raw);
  assert.equal(event.event, "charge.success");
  assert.equal(event.data.reference, "uto_test_123");
  assert.equal(event.data.amount, 250000);
});

test("rejects malformed raw webhook JSON", () => {
  assert.throws(() => parsePaystackWebhookEvent(Buffer.from("{invalid")));
});

test("rejects non-object webhook JSON", () => {
  assert.throws(() => parsePaystackWebhookEvent(Buffer.from("[]")));
  assert.throws(() => parsePaystackWebhookEvent(null));
});

test("accepts a complete already parsed object for isolated controller integrations", () => {
  const event = {
    event: "charge.success",
    data: { reference: "ref", status: "success", currency: "NGN", amount: 100 },
  };
  assert.equal(parsePaystackWebhookEvent(event), event);
});

test("rejects charge.success events without complete transaction data", () => {
  assert.throws(() => parsePaystackWebhookEvent(Buffer.from(JSON.stringify({
    event: "charge.success",
    data: { reference: "ref", status: "success", currency: "NGN" },
  }))));
  assert.throws(() => parsePaystackWebhookEvent({
    event: "charge.success",
    data: { reference: "", status: "success", currency: "NGN", amount: 100 },
  }));
});

test("accepts other named event types without charge data", () => {
  assert.equal(
    parsePaystackWebhookEvent(Buffer.from(JSON.stringify({ event: "transfer.success" }))).event,
    "transfer.success"
  );
});

test("rejects payloads without an event name", () => {
  assert.throws(() => parsePaystackWebhookEvent(Buffer.from("{}")));
});
