const test = require("node:test");
const assert = require("node:assert/strict");
const { classifyPaymentFulfillmentEvidence } = require("../src/services/paymentFulfillmentReconciliationService");

test("coin reconciliation reports all_satisfied only with ledger, operation marker and successful payment", () => {
  const result = classifyPaymentFulfillmentEvidence({
    payment: { userId: "user-1", status: "success" },
    workItem: { paymentType: "coins", operationId: "op-1", status: "completed" },
    ledger: { effectType: "coin_credit" },
    walletMarker: { _id: "wallet-1" },
  });
  assert.equal(result.rollup, "all_satisfied");
});

test("unapplied pending payment with no effect evidence is all_missing", () => {
  const result = classifyPaymentFulfillmentEvidence({
    payment: { userId: "user-1", status: "pending" },
    workItem: { paymentType: "coins", operationId: "op-2", status: "pending" },
    ledger: null,
    walletMarker: null,
  });
  assert.equal(result.rollup, "all_missing");
});

test("mixed local evidence is partially_applied and never triggers a financial mutation", () => {
  const result = classifyPaymentFulfillmentEvidence({
    payment: { userId: "user-1", status: "pending" },
    workItem: { paymentType: "coins", operationId: "op-3", status: "in_progress" },
    ledger: { effectType: "coin_credit" },
    walletMarker: null,
  });
  assert.equal(result.rollup, "partially_applied");
  assert.equal(result.outcomes.financialEffect.state, "satisfied");
});

test("subscription evidence with a mismatched user or plan is uncertain", () => {
  const result = classifyPaymentFulfillmentEvidence({
    payment: { userId: "user-1", status: "success" },
    workItem: { paymentType: "subscription", planId: "plan-1", operationId: "op-4", status: "completed" },
    ledger: { effectType: "subscription_activation" },
    subscription: { userId: "user-2", planId: "plan-1" },
  });
  assert.equal(result.rollup, "uncertain");
});

test("unexpected effect type or completed-state evidence gap is uncertain", () => {
  const result = classifyPaymentFulfillmentEvidence({
    payment: { userId: "user-1", status: "success" },
    workItem: { paymentType: "coins", operationId: "op-5", status: "completed" },
    ledger: { effectType: "subscription_activation" },
    walletMarker: { _id: "wallet-1" },
  });
  assert.equal(result.rollup, "uncertain");
});

test("reconciliation reads a consistent snapshot and writes evidence metadata only", async () => {
  const createService = require("../src/services/paymentFulfillmentReconciliationService");
  const workItem = { _id: "work-1", paymentId: "payment-1", operationId: "operation-1", paymentType: "coins", status: "completed", claimGeneration: 2, reconciledAt: null };
  const payment = { _id: "payment-1", userId: "user-1", status: "success" };
  const session = {
    withTransaction: async (callback, options) => {
      assert.deepEqual(options.readConcern, { level: "snapshot" });
      await callback();
    },
    endSession: async () => {},
  };
  const query = (value) => ({ session() { return this; }, select() { return this; }, lean: async () => value });
  let metadataUpdate;
  const PaymentFulfillment = {
    findOne: () => query(workItem),
    updateOne: async (filter, update) => { metadataUpdate = { filter, update }; return { matchedCount: 1 }; },
  };
  const service = createService({
    mongoose: { startSession: async () => session },
    Payment: { findById: () => query(payment) },
    PaymentEffect: { find: () => query([{ effectType: "coin_credit" }]) },
    PaymentFulfillment,
    UserCoinWallet: { findOne: () => query({ _id: "wallet-1" }) },
    UserSubscription: { find: () => query([]) },
    clock: () => new Date("2027-01-02T11:00:00.000Z"),
  });
  const result = await service.reconcilePayment("payment-1");
  assert.equal(result.rollup, "all_satisfied");
  assert.equal(metadataUpdate.update.$set.reconciliationRollup, "all_satisfied");
  assert.equal(metadataUpdate.filter.status, "completed");
  assert.equal(metadataUpdate.filter.claimGeneration, 2);
  assert.equal(metadataUpdate.update.$set.reconciledBy, "system:payment-fulfillment-reconciler");
});

test("reconciliation compare-and-set refuses to overwrite a newer worker snapshot", async () => {
  const createService = require("../src/services/paymentFulfillmentReconciliationService");
  const workItem = { _id: "work-2", paymentId: "payment-2", operationId: "operation-2", paymentType: "coins", status: "failed", claimGeneration: 3, reconciledAt: null };
  const session = { withTransaction: async (callback) => callback(), endSession: async () => {} };
  const query = (value) => ({ session() { return this; }, select() { return this; }, lean: async () => value });
  const service = createService({
    mongoose: { startSession: async () => session },
    Payment: { findById: () => query({ _id: "payment-2", userId: "user-2", status: "pending" }) },
    PaymentEffect: { find: () => query([]) },
    PaymentFulfillment: { findOne: () => query(workItem), updateOne: async () => ({ matchedCount: 0 }) },
    UserCoinWallet: { findOne: () => query(null) },
    UserSubscription: { find: () => query([]) },
  });
  const result = await service.reconcilePayment("payment-2");
  assert.equal(result.status, "stale_snapshot");
});

test("coin ledger remains authoritative when an old operation marker has aged out of the bounded wallet window", () => {
  const result = classifyPaymentFulfillmentEvidence({
    payment: { userId: "user-1", status: "success" },
    workItem: { paymentType: "coins", operationId: "op-old", status: "completed" },
    ledger: { effectType: "coin_credit" },
    walletMarker: null,
  });
  assert.equal(result.rollup, "all_satisfied");
});
