const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const createPaymentFulfillmentWorker = require("../src/services/paymentFulfillmentWorker");
const WorkerStateSchema = require("../src/models/PaymentFulfillmentWorkerState").schema;

test("global retry limiter enforces five concurrent retry claims atomically", async (t) => {
  const uri = process.env.PAYMENT_TEST_MONGO_URI;
  if (!uri) { t.skip("PAYMENT_TEST_MONGO_URI is not configured"); return; }
  const connection = await mongoose.createConnection(uri, { dbName: "obiuto_payment_worker_limiter_test" }).asPromise();
  try {
    await connection.dropDatabase();
    const WorkerState = connection.model("PaymentFulfillmentWorkerState", WorkerStateSchema);
    await WorkerState.create({ _id: "global", activeRetryClaims: [], retryAttemptTimestamps: [] });
    const records = Array.from({ length: 7 }, (_, index) => ({
      _id: `fulfillment-${index}`, paymentId: `payment-${index}`, operationId: `operation-${index}`, paymentType: "coins",
      status: "in_progress", manualReview: false, attemptCount: 1, claimGeneration: 0,
      leaseExpiresAt: new Date(Date.now() - 1000), createdAt: new Date(),
    }));
    const PaymentFulfillment = {
      findOne(filter) { return { lean: async () => records.find((item) => item.paymentId === filter.paymentId) }; },
      findById(id) { return { lean: async () => records.find((item) => item._id === id) }; },
      async findOneAndUpdate(filter, update) {
        const item = records.find((candidate) => candidate._id === filter._id && candidate.attemptCount < 3 &&
          (candidate.status === "pending" || (candidate.status === "failed" && candidate.nextAttemptAt <= new Date()) ||
          (candidate.status === "in_progress" && candidate.leaseExpiresAt <= new Date())));
        if (!item) return null;
        Object.assign(item, update.$set);
        item.claimGeneration += update.$inc.claimGeneration;
        item.attemptCount += update.$inc.attemptCount;
        return item;
      },
      async updateOne(filter, update) {
        const item = records.find((candidate) => candidate._id === filter._id && candidate.claimGeneration === filter.claimGeneration);
        if (item) Object.assign(item, update.$set);
        return { matchedCount: item ? 1 : 0 };
      },
      async updateMany() { return { modifiedCount: 0 }; },
    };
    const Payment = { async findById(id) { return { _id: id, userId: "user-1" }; } };
    const UserCoinWallet = { async findOne() { return null; } };
    const UserSubscription = { async findOne() { return null; } };
    const PaymentEffect = { async exists() { return false; } };
    const worker = createPaymentFulfillmentWorker({
      Payment, PaymentEffect, PaymentFulfillment, WorkerState, UserCoinWallet, UserSubscription, workerId: "limiter-test",
      fulfillPayment: async (payment, options) => {
        const item = records.find((candidate) => candidate.paymentId === payment._id);
        item.status = "completed";
        item.claimGeneration = options.fulfillmentClaim.claimGeneration;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { message: "completed" };
      },
    });
    const results = await Promise.all(records.map((item) => worker.processPayment(item.paymentId)));
    assert.equal(results.filter((result) => result.status === "completed").length, 5);
    assert.equal(results.filter((result) => result.status === "retry_deferred_by_global_cap").length, 2);
    const state = await WorkerState.findById("global").lean();
    assert.equal(state.activeRetryClaims.length, 0);
    assert.equal(state.retryAttemptTimestamps.length, 5);

    // Fill the remaining rolling-window budget. The 31st retry reservation
    // must be deferred even though no retry is currently active.
    await WorkerState.updateOne(
      { _id: "global" },
      { $push: { retryAttemptTimestamps: { $each: Array.from({ length: 25 }, (_, index) => ({ token: "window-fill-" + index, at: new Date() })) } } }
    );
    const deferred = records.find((item) => item.status === "in_progress");
    const rateLimited = await worker.processPayment(deferred.paymentId);
    assert.equal(rateLimited.status, "retry_deferred_by_global_cap");
    assert.equal(deferred.attemptCount, 1);
  } finally {
    await connection.dropDatabase();
    await connection.close();
  }
});
