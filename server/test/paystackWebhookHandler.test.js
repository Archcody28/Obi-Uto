const test = require("node:test");
const assert = require("node:assert/strict");
const createPaystackWebhookHandler = require("../src/services/createPaystackWebhookHandler");
const createPaymentFulfillmentQueue = require("../src/services/paymentFulfillmentQueue");

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function setup({ event, payment, signatureValid = true, enqueue } = {}) {
  const calls = { lookup: 0, enqueue: 0 };
  const Payment = {
    async findOne(filter) {
      calls.lookup += 1;
      assert.equal(filter.reference, event?.data?.reference);
      return payment || null;
    },
  };
  const handler = createPaystackWebhookHandler({
    Payment,
    verifySignature: () => signatureValid,
    parseEvent: () => event,
    enqueueVerifiedPayment: async (value) => {
      calls.enqueue += 1;
      if (enqueue) return enqueue(value);
    },
    logger: { log() {} },
  });
  return { handler, calls };
}

const event = {
  event: "charge.success",
  data: { reference: "OBI_ref_1", status: "success", currency: "NGN", amount: 500000 },
};
const payment = {
  _id: "payment-1",
  userId: "user-1",
  reference: "OBI_ref_1",
  amount: 5000,
  paymentType: "coins",
  coinsPurchased: 250,
};

test("valid signed charge is durably queued and acknowledged without running financial effects", async () => {
  const { handler, calls } = setup({ event, payment });
  const res = responseRecorder();
  await handler({ body: Buffer.from("raw"), headers: { "paystack-signature": "valid" } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { received: true, queued: true });
  assert.equal(calls.lookup, 1);
  assert.equal(calls.enqueue, 1);
});

test("duplicate webhook deliveries converge on one durable fulfillment record", async () => {
  const records = new Map();
  const queueModel = {
    async findOne({ paymentId }) { return records.get(String(paymentId)) || null; },
    async create(document) {
      const key = String(document.paymentId);
      if (records.has(key)) {
        const error = new Error("duplicate key");
        error.code = 11000;
        throw error;
      }
      const record = { ...document };
      records.set(key, record);
      return record;
    },
  };
  const enqueue = createPaymentFulfillmentQueue({ PaymentFulfillment: queueModel });
  const { handler } = setup({ event, payment, enqueue });
  const req = { body: Buffer.from("raw"), headers: { "paystack-signature": "valid" } };
  const first = responseRecorder();
  const second = responseRecorder();

  await handler(req, first);
  await handler(req, second);

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(records.size, 1);
});

test("invalid signature is rejected before payment lookup or enqueue", async () => {
  const { handler, calls } = setup({ event, payment, signatureValid: false });
  const res = responseRecorder();
  await handler({ body: Buffer.from("raw"), headers: {} }, res);

  assert.equal(res.statusCode, 401);
  assert.equal(calls.lookup, 0);
  assert.equal(calls.enqueue, 0);
});

test("malformed payload is rejected before payment lookup", async () => {
  let lookup = 0;
  let enqueue = 0;
  const handler = createPaystackWebhookHandler({
    Payment: { findOne: async () => { lookup += 1; return payment; } },
    enqueueVerifiedPayment: async () => { enqueue += 1; },
    verifySignature: () => true,
    parseEvent: () => { throw new Error("invalid JSON"); },
    logger: { log() {} },
  });
  const res = responseRecorder();
  await handler({ body: Buffer.from("raw"), headers: {} }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(lookup, 0);
  assert.equal(enqueue, 0);
});

test("contradictory status and amount mismatch remain retryable and are never queued", async () => {
  for (const badEvent of [
    { ...event, data: { ...event.data, status: "failed" } },
    { ...event, data: { ...event.data, currency: "USD" } },
    { ...event, data: { ...event.data, amount: 499999 } },
  ]) {
    const { handler, calls } = setup({ event: badEvent, payment });
    const res = responseRecorder();
    await handler({ body: Buffer.from("raw"), headers: {} }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.retryable, true);
    assert.equal(calls.enqueue, 0);
  }
});

test("a success webhook cannot silently reopen a payment already marked failed", async () => {
  const failedPayment = { ...payment, status: "failed" };
  const { handler, calls } = setup({ event, payment: failedPayment });
  const res = responseRecorder();
  await handler({ body: Buffer.from("raw"), headers: {} }, res);

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.retryable, true);
  assert.match(res.body.error, /requires investigation/);
  assert.equal(calls.enqueue, 0);
});

test("unknown payment is not acknowledged as queued", async () => {
  const { handler, calls } = setup({ event, payment: null });
  const res = responseRecorder();
  await handler({ body: Buffer.from("raw"), headers: {} }, res);

  assert.equal(res.statusCode, 404);
  assert.equal(calls.enqueue, 0);
});
