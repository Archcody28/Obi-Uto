const test = require("node:test");
const assert = require("node:assert/strict");
const createPaymentFulfillmentQueue = require("../src/services/paymentFulfillmentQueue");

function makePaymentFulfillmentModel() {
  const records = new Map();
  return {
    records,
    async findOne(filter) {
      return records.get(String(filter.paymentId)) || null;
    },
    async create(document) {
      const key = String(document.paymentId);
      if (records.has(key)) {
        const error = new Error("duplicate key");
        error.code = 11000;
        throw error;
      }
      const record = { ...document, _id: "fulfillment-" + key };
      records.set(key, record);
      return record;
    },
  };
}

test("verified payment is durably queued with an immutable effect snapshot", async () => {
  const PaymentFulfillment = makePaymentFulfillmentModel();
  const enqueue = createPaymentFulfillmentQueue({
    PaymentFulfillment,
    clock: () => new Date("2027-01-02T10:00:00.000Z"),
  });
  const payment = {
    _id: "payment-1",
    userId: "user-1",
    reference: "OBI_payment-1",
    paymentType: "coins",
    amount: 5000,
    coinsPurchased: 700,
  };

  const record = await enqueue(payment);
  assert.equal(record.status, "pending");
  assert.equal(record.paymentType, "coins");
  assert.equal(record.amount, 5000);
  assert.equal(record.coinsPurchased, 700);
  assert.equal(record.reference, payment.reference);
  assert.ok(record.operationId);
  assert.equal(PaymentFulfillment.records.size, 1);
});

test("duplicate verification returns the existing matching work item", async () => {
  const PaymentFulfillment = makePaymentFulfillmentModel();
  const enqueue = createPaymentFulfillmentQueue({ PaymentFulfillment });
  const payment = {
    _id: "payment-2",
    userId: "user-2",
    reference: "OBI_payment-2",
    paymentType: "subscription",
    amount: 12000,
    subscriptionId: "plan-1",
  };

  const first = await enqueue(payment);
  const second = await enqueue(payment);
  assert.equal(second, first);
  assert.equal(PaymentFulfillment.records.size, 1);
});

test("conflicting verified payment snapshot is rejected for manual investigation", async () => {
  const PaymentFulfillment = makePaymentFulfillmentModel();
  const enqueue = createPaymentFulfillmentQueue({ PaymentFulfillment });
  const payment = {
    _id: "payment-3",
    userId: "user-3",
    reference: "OBI_payment-3",
    paymentType: "coins",
    amount: 5000,
    coinsPurchased: 700,
  };

  await enqueue(payment);
  await assert.rejects(
    enqueue({ ...payment, coinsPurchased: 1500 }),
    /does not match/
  );
  assert.equal(PaymentFulfillment.records.size, 1);
});

test("unsupported or incomplete payment cannot enter the durable queue", async () => {
  const PaymentFulfillment = makePaymentFulfillmentModel();
  const enqueue = createPaymentFulfillmentQueue({ PaymentFulfillment });
  await assert.rejects(enqueue({ _id: "payment-4" }), /identity/);
  await assert.rejects(enqueue({
    _id: "payment-5",
    userId: "user-5",
    reference: "OBI_payment-5",
    paymentType: "other",
    amount: 100,
  }), /Unsupported/);
  assert.equal(PaymentFulfillment.records.size, 0);
});


test("a payment already recorded as failed cannot be queued", async () => {
  const PaymentFulfillment = makePaymentFulfillmentModel();
  const enqueue = createPaymentFulfillmentQueue({ PaymentFulfillment });
  await assert.rejects(
    enqueue({
      _id: "payment-failed",
      userId: "user-failed",
      reference: "OBI_payment-failed",
      paymentType: "coins",
      amount: 5000,
      coinsPurchased: 700,
      status: "failed",
    }),
    /recorded as failed/
  );
  assert.equal(PaymentFulfillment.records.size, 0);
});
