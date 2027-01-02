const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const createPaymentInitializationService = require("../src/services/paymentInitializationService");

function makePurchaseIntentStore() {
  const records = [];
  return {
    records,
    findOne: async (filter) => records.find((item) =>
      String(item.userId) === String(filter.userId) &&
      item.paymentType === filter.paymentType &&
      item.requestId === filter.requestId
    ) || null,
    create: async (data) => {
      const record = { _id: new mongoose.Types.ObjectId(), ...data };
      records.push(record);
      return record;
    },
    updateOne: async (filter, update) => {
      const record = records.find((item) => String(item._id) === String(filter._id));
      if (record) Object.assign(record, update.$set);
    },
  };
}

function makePaymentStore() {
  const records = [];
  return {
    records,
    findOne: async (filter) => records.find((item) =>
      item.requestId === filter.requestId &&
      String(item.userId) === String(filter.userId) &&
      item.paymentType === filter.paymentType
    ) || null,
    create: async (data) => {
      if (records.some((item) => String(item._id) === String(data._id))) {
        const error = new Error("duplicate key");
        error.code = 11000;
        throw error;
      }
      const record = {
        ...data,
        save: async () => {},
        toObject() { return { ...this }; },
      };
      records.push(record);
      return record;
    },
  };
}

const input = {
  userId: new mongoose.Types.ObjectId(),
  email: "buyer@example.com",
  amount: 2000,
  paymentType: "coins",
  coinsPurchased: 250,
  metadata: { coins: 250 },
  requestId: "purchase-request-123",
};

test("creates immutable purchase evidence before Payment persistence and Paystack initialization", async () => {
  const events = [];
  const PurchaseIntent = makePurchaseIntentStore();
  const Payment = makePaymentStore();
  const originalCreate = PurchaseIntent.create;
  PurchaseIntent.create = async (data) => {
    events.push("intent");
    return originalCreate(data);
  };
  const originalPaymentCreate = Payment.create;
  Payment.create = async (data) => {
    events.push("payment");
    return originalPaymentCreate(data);
  };
  const service = createPaymentInitializationService({
    Payment,
    PurchaseIntent,
    initializePayment: async (_email, _amount, _metadata, reference) => {
      events.push("paystack");
      assert.equal(PurchaseIntent.records[0].reference, reference);
      return { reference, authorization_url: "https://checkout.example/pay", access_code: "access-1" };
    },
  });

  const result = await service(input);
  assert.deepEqual(events, ["intent", "payment", "paystack"]);
  assert.equal(Payment.records.length, 1);
  assert.equal(String(Payment.records[0].purchaseIntentId), String(PurchaseIntent.records[0]._id));
  assert.equal(PurchaseIntent.records[0].status, "initialized");
  assert.equal(result.reused, false);
});

test("reuses the existing intent and does not initialize an ambiguous checkout again", async () => {
  const PurchaseIntent = makePurchaseIntentStore();
  const Payment = makePaymentStore();
  const service = createPaymentInitializationService({
    Payment,
    PurchaseIntent,
    initializePayment: async () => {
      throw new Error("must not call provider");
    },
  });
  await assert.rejects(
    service(input),
    (error) => error.status === 502 && error.recoveryRequired === true && /outcome is uncertain/.test(error.message)
  );
  assert.equal(PurchaseIntent.records.length, 1);
  assert.equal(Payment.records[0].initializationStatus, "uncertain");
  await assert.rejects(
    service(input),
    (error) => error.status === 409 && error.recoveryRequired === true
  );
  assert.equal(PurchaseIntent.records.length, 1);
  assert.equal(Payment.records.length, 1);
});
