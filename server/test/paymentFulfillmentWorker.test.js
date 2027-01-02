const test = require("node:test");
const assert = require("node:assert/strict");
const createPaymentFulfillmentWorker = require("../src/services/paymentFulfillmentWorker");

function fixture({ attemptCount = 0, effectExists = false, financialEffectExists = false, fulfillError = null, retrySlotAvailable = true, failFailureTransition = false } = {}) {
  const now = new Date("2027-01-02T10:00:00.000Z");
  const record = {
    _id: "fulfillment-1", paymentId: "payment-1", operationId: "operation-1", paymentType: "coins", status: "pending",
    manualReview: false, attemptCount, claimGeneration: 0, createdAt: now,
  };
  const PaymentFulfillment = {
    findOne() { return { lean: async () => ({ ...record }) }; },
    findById() { return { lean: async () => ({ ...record }) }; },
    async findOneAndUpdate(filter, update) {
      if (record.manualReview || record.attemptCount >= 3) return null;
      const eligible = record.status === "pending" || (record.status === "failed" && record.nextAttemptAt <= now) || (record.status === "in_progress" && record.leaseExpiresAt <= now);
      if (!eligible) return null;
      Object.assign(record, update.$set);
      record.claimGeneration += update.$inc.claimGeneration;
      record.attemptCount += update.$inc.attemptCount;
      record.attemptHistory = [...(record.attemptHistory || []), update.$push.attemptHistory];
      return { ...record };
    },
    async updateOne(filter, update) {
      if (failFailureTransition && update.$set?.status === "failed") {
        throw new Error("failure transition persistence unavailable");
      }
      if (record.status === filter.status && record.claimGeneration === filter.claimGeneration && record.claimedBy === filter.claimedBy) {
        Object.assign(record, update.$set);
        record.attemptHistory = [...(record.attemptHistory || []), update.$push.attemptHistory];
      }
      return { matchedCount: 1 };
    },
    async updateMany() { return { modifiedCount: 0 }; },
  };
  const Payment = { async findById() { return { _id: "payment-1", userId: "user-1" }; } };
  const UserCoinWallet = { async findOne() { return financialEffectExists ? { _id: "wallet-1" } : null; } };
  const UserSubscription = { async findOne() { return null; } };
  const PaymentEffect = { async exists() { return effectExists; } };
  const releasedRetrySlots = [];
  const WorkerState = {
    async updateOne(_filter, update) {
      if (update.$pull?.activeRetryClaims?.token) releasedRetrySlots.push(update.$pull.activeRetryClaims.token);
      return { matchedCount: 1 };
    },
    async findOneAndUpdate() { return retrySlotAvailable ? { _id: "global" } : null; },
  };
  const worker = createPaymentFulfillmentWorker({
    Payment, PaymentEffect, PaymentFulfillment, WorkerState, UserCoinWallet, UserSubscription, workerId: "worker-test",
    clock: () => new Date(now),
    fulfillPayment: async (_payment, options) => {
      if (fulfillError) throw fulfillError;
      assert.equal(options.fulfillmentClaim.claimGeneration, 1);
      Object.assign(record, { status: "completed", completedAt: now });
      return { message: "Coins credited" };
    },
  });
  if (attemptCount > 0) {
    record.status = "failed";
    record.nextAttemptAt = now;
  }
  return { worker, record, now, releasedRetrySlots };
}

test("worker claims and completes a queued item with a fenced generation", async () => {
  const { worker, record } = fixture();
  const result = await worker.processPayment("payment-1");
  assert.equal(result.status, "completed");
  assert.equal(record.status, "completed");
  assert.equal(record.attemptCount, 1);
  assert.equal(record.claimGeneration, 1);
});

test("worker schedules a fixed ten-minute retry only when no effect ledger exists", async () => {
  const { worker, record, now } = fixture({ fulfillError: new Error("transaction aborted") });
  const result = await worker.processPayment("payment-1");
  assert.equal(result.status, "failed");
  assert.equal(record.manualReview, false);
  assert.equal(record.nextAttemptAt.getTime() - now.getTime(), 600000);
});

test("worker sends uncertain outcomes directly to manual review", async () => {
  const { worker, record } = fixture({ effectExists: true, fulfillError: new Error("commit outcome uncertain") });
  const result = await worker.processPayment("payment-1");
  assert.equal(result.status, "manual_review");
  assert.equal(record.manualReview, true);
});

test("third failed safe attempt requires manual review", async () => {
  const { worker, record } = fixture({ attemptCount: 2, fulfillError: new Error("transaction aborted") });
  const result = await worker.processPayment("payment-1");
  assert.equal(result.status, "manual_review");
  assert.equal(record.attemptCount, 3);
  assert.equal(record.manualReview, true);
});

test("global retry cap defers work without consuming an attempt when no slot is available", async () => {
  const { worker, record } = fixture({ attemptCount: 1, retrySlotAvailable: false });
  const result = await worker.processPayment("payment-1");
  assert.equal(result.status, "retry_deferred_by_global_cap");
  assert.equal(record.attemptCount, 1);
  assert.equal(record.claimGeneration, 0);
});

test("safe retries cannot run before the fixed ten-minute due time", async () => {
  const { worker, record, now } = fixture({ attemptCount: 1 });
  record.status = "failed";
  record.nextAttemptAt = new Date(now.getTime() + 600000);
  const result = await worker.processPayment("payment-1");
  assert.equal(result.status, "retry_scheduled");
  assert.equal(record.attemptCount, 1);
});

test("orphaned financial-effect marker prevents automatic retry even without a ledger row", async () => {
  const { worker, record } = fixture({ financialEffectExists: true, fulfillError: new Error("transaction aborted") });
  const result = await worker.processPayment("payment-1");
  assert.equal(result.status, "manual_review");
  assert.equal(record.manualReview, true);
  assert.equal(record.lastOutcome, "uncertain_outcome_manual_review");
});


test("worker releases a global retry slot even when failure-state persistence throws", async () => {
  const { worker, releasedRetrySlots } = fixture({
    attemptCount: 1,
    fulfillError: new Error("transient fulfillment failure"),
    failFailureTransition: true,
  });
  await assert.rejects(worker.processPayment("payment-1"), /failure transition persistence unavailable/);
  assert.equal(releasedRetrySlots.length, 1);
  assert.ok(releasedRetrySlots[0]);
});
