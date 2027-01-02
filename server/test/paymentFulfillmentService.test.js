const test = require("node:test");
const assert = require("node:assert/strict");
const createService = require("../src/services/paymentFulfillmentService");

function createHarness({ plan = { durationDays: 30 }, failWallet = false, purchaseIntent = null } = {}) {
  const ledger = new Map();
  let coins = 0;
  let paymentStatus = "pending";
  let premiumUpdates = 0;
  const session = { withTransaction: async (callback) => callback(), endSession: async () => {} };
  const PaymentEffect = {
    findOne: (_filter) => ({ session: async () => ledger.get(_filter.paymentId + ":" + _filter.effectType) || null }),
    create: async ([effect]) => {
      const key = effect.paymentId + ":" + effect.effectType;
      if (ledger.has(key)) {
        const error = new Error("duplicate effect");
        error.code = 11000;
        throw error;
      }
      ledger.set(key, effect);
    },
  };
  const Payment = {
    updateOne: async (_filter, update) => { paymentStatus = update.$set.status; },
  };
  const UserCoinWallet = {
    findOneAndUpdate: async (_filter, update) => {
      if (failWallet) throw new Error("wallet unavailable");
      coins += update.$inc.coins;
      return { coins };
    },
  };
  const UserSubscription = {
    create: async ([record]) => ({ ...record }),
  };
  const SubscriptionPlan = {
    findById: () => ({ session: async () => plan }),
  };
  const User = {
    updateOne: async () => { premiumUpdates += 1; },
  };
  const PurchaseIntent = purchaseIntent ? { findOne: () => ({ session: async () => purchaseIntent }) } : null;
  const service = createService({
    PurchaseIntent,
    mongoose: { startSession: async () => session },
    Payment, PaymentEffect, UserSubscription, SubscriptionPlan, UserCoinWallet, User,
  });
  return {
    service,
    get coins() { return coins; },
    get paymentStatus() { return paymentStatus; },
    get ledgerSize() { return ledger.size; },
    get premiumUpdates() { return premiumUpdates; },
  };
}

test("repeated coin fulfillment applies one wallet credit", async () => {
  const h = createHarness();
  const payment = { _id: "payment-1", userId: "user-1", paymentType: "coins", coinsPurchased: 250 };
  await h.service(payment);
  await h.service(payment);
  assert.equal(h.coins, 250);
  assert.equal(h.ledgerSize, 1);
  assert.equal(h.paymentStatus, "success");
});

test("repeated subscription fulfillment creates one durable effect", async () => {
  const h = createHarness();
  const payment = { _id: "payment-2", userId: "user-1", paymentType: "subscription", subscriptionId: "plan-1" };
  await h.service(payment);
  await h.service(payment);
  assert.equal(h.ledgerSize, 1);
  assert.equal(h.premiumUpdates, 1);
  assert.equal(h.paymentStatus, "success");
});

test("failed wallet effect does not mark payment successful or write a ledger record", async () => {
  const h = createHarness({ failWallet: true });
  const payment = { _id: "payment-3", userId: "user-1", paymentType: "coins", coinsPurchased: 100 };
  await assert.rejects(h.service(payment), /wallet unavailable/);
  assert.equal(h.paymentStatus, "pending");
  assert.equal(h.ledgerSize, 0);
});


test("rejects fulfillment when immutable purchase evidence conflicts with the payment", async () => {
  const h = createHarness({
    purchaseIntent: {
      userId: "user-1",
      paymentId: "payment-intent-1",
      paymentType: "coins",
      amount: 5000,
      currency: "NGN",
      coinsPurchased: 250,
      reference: "ref-1",
      status: "initialized",
    },
  });
  const payment = {
    _id: "payment-intent-1",
    purchaseIntentId: "intent-1",
    userId: "user-1",
    paymentType: "coins",
    amount: 5000,
    coinsPurchased: 700,
    reference: "ref-1",
  };
  await assert.rejects(h.service(payment), /PurchaseIntent evidence/);
  assert.equal(h.coins, 0);
  assert.equal(h.ledgerSize, 0);
  assert.equal(h.paymentStatus, "pending");
});

test("does not fulfill a PurchaseIntent already placed in manual review", async () => {
  const h = createHarness({
    purchaseIntent: {
      userId: "user-1",
      paymentId: "payment-intent-2",
      paymentType: "coins",
      amount: 5000,
      currency: "NGN",
      coinsPurchased: 700,
      reference: "ref-2",
      status: "manual_review",
    },
  });
  await assert.rejects(h.service({
    _id: "payment-intent-2",
    purchaseIntentId: "intent-2",
    userId: "user-1",
    paymentType: "coins",
    amount: 5000,
    coinsPurchased: 700,
    reference: "ref-2",
  }), /PurchaseIntent evidence/);
  assert.equal(h.coins, 0);
  assert.equal(h.ledgerSize, 0);
});
