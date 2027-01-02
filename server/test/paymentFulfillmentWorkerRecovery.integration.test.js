const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const mongoUri = process.env.PAYMENT_TEST_MONGO_URI;

test("durable worker retries a safe failure, commits once, and reconciles the completed payment", { skip: !mongoUri }, async (t) => {
  const connection = await mongoose.createConnection(mongoUri, {
    dbName: "obiuto_payment_worker_recovery_test",
    serverSelectionTimeoutMS: 10000,
  }).asPromise();

  try {
    assert.equal(
      connection.client.topology?.description?.type,
      "ReplicaSetWithPrimary",
      "worker recovery integration tests require a replica-set primary"
    );

    const Payment = connection.model("Payment", require("../src/models/Payment").schema);
    const PaymentEffect = connection.model("PaymentEffect", require("../src/models/PaymentEffect").schema);
    const PaymentFulfillment = connection.model("PaymentFulfillment", require("../src/models/PaymentFulfillment").schema);
    const WorkerState = connection.model(
      "PaymentFulfillmentWorkerState",
      require("../src/models/PaymentFulfillmentWorkerState").schema
    );
    const UserCoinWallet = connection.model("UserCoinWallet", require("../src/models/UserCoinWallet").schema);
    const UserSubscription = connection.model("UserSubscription", require("../src/models/UserSubscription").schema);

    await Promise.all([
      PaymentEffect.collection.createIndex(
        { paymentId: 1, effectType: 1 },
        { unique: true, name: "uniq_payment_effect" }
      ),
      PaymentFulfillment.collection.createIndex(
        { paymentId: 1 },
        { unique: true, name: "uniq_payment_fulfillment_payment" }
      ),
      PaymentFulfillment.collection.createIndex(
        { operationId: 1 },
        { unique: true, name: "uniq_payment_fulfillment_operation" }
      ),
      UserCoinWallet.collection.createIndex({ userId: 1 }, { unique: true, name: "uniq_wallet_user" }),
      WorkerState.collection.createIndex({ _id: 1 }, { unique: true, name: "_id_" }),
    ]);
    await WorkerState.create({ _id: "global", activeRetryClaims: [], retryAttemptTimestamps: [] });

    const userId = new mongoose.Types.ObjectId();
    const payment = await Payment.create({
      userId,
      amount: 1200,
      reference: "worker-recovery-" + userId,
      status: "pending",
      paymentType: "coins",
      coinsPurchased: 300,
    });
    const workItem = await PaymentFulfillment.create({
      paymentId: payment._id,
      operationId: new mongoose.Types.ObjectId(),
      paymentType: "coins",
      amount: 1200,
      currency: "NGN",
      coinsPurchased: 300,
      reference: payment.reference,
      status: "pending",
    });

    const createFulfillmentService = require("../src/services/paymentFulfillmentService");
    const actualFulfill = createFulfillmentService({
      mongoose: connection,
      Payment,
      PaymentEffect,
      PaymentFulfillment,
      UserSubscription,
      SubscriptionPlan: connection.model(
        "SubscriptionPlan",
        require("../src/models/SubscriptionPlan").schema
      ),
      UserCoinWallet,
      User: connection.model("User", require("../src/models/User").schema),
    });

    let now = new Date("2027-01-02T12:00:00.000Z");
    let fulfillmentCalls = 0;
    const fulfillWithOneSafeFailure = async (...args) => {
      fulfillmentCalls += 1;
      if (fulfillmentCalls === 1) throw new Error("simulated transient pre-transaction failure");
      return actualFulfill(...args);
    };

    const createWorker = require("../src/services/paymentFulfillmentWorker");
    const worker = createWorker({
      Payment,
      PaymentEffect,
      PaymentFulfillment,
      WorkerState,
      UserCoinWallet,
      UserSubscription,
      fulfillPayment: fulfillWithOneSafeFailure,
      workerId: "recovery-integration-worker",
      clock: () => new Date(now),
    });

    const first = await worker.processPayment(payment._id);
    assert.equal(first.status, "failed");
    assert.equal(fulfillmentCalls, 1);

    const afterFirstAttempt = await PaymentFulfillment.findById(workItem._id).lean();
    assert.equal(afterFirstAttempt.attemptCount, 1);
    assert.equal(afterFirstAttempt.manualReview, false);
    assert.equal(afterFirstAttempt.nextAttemptAt.getTime(), now.getTime() + 600000);
    assert.equal(await PaymentEffect.countDocuments({ paymentId: payment._id }), 0);
    assert.equal(await UserCoinWallet.countDocuments({ userId }), 0);

    now = new Date(now.getTime() + 600000);
    const second = await worker.processPayment(payment._id);
    assert.equal(second.status, "completed");
    assert.equal(fulfillmentCalls, 2);

    const wallet = await UserCoinWallet.findOne({ userId }).lean();
    const completedWork = await PaymentFulfillment.findById(workItem._id).lean();
    assert.equal(wallet.coins, 300);
    assert.equal(wallet.totalPurchased, 300);
    assert.ok(wallet.appliedCreditOperations.some((id) => String(id) === String(workItem.operationId)));
    assert.equal(await PaymentEffect.countDocuments({ paymentId: payment._id, effectType: "coin_credit" }), 1);
    assert.equal((await Payment.findById(payment._id).lean()).status, "success");
    assert.equal(completedWork.status, "completed");
    assert.equal(completedWork.attemptCount, 2);
    assert.equal(completedWork.claimGeneration, 2);

    const createReconciler = require("../src/services/paymentFulfillmentReconciliationService");
    const reconciler = createReconciler({
      mongoose: connection,
      Payment,
      PaymentEffect,
      PaymentFulfillment,
      UserCoinWallet,
      UserSubscription,
      clock: () => new Date(now),
    });
    const reconciliation = await reconciler.reconcilePayment(payment._id);
    assert.equal(reconciliation.status, "reconciled");
    assert.equal(reconciliation.rollup, "all_satisfied");

    const persisted = await PaymentFulfillment.findById(workItem._id).lean();
    assert.equal(persisted.reconciliationRollup, "all_satisfied");
    assert.ok(persisted.reconciledAt);
    const limiterState = await WorkerState.findById("global").lean();
    assert.equal(limiterState.activeRetryClaims.length, 0);
    assert.equal(limiterState.retryAttemptTimestamps.length, 1);
  } finally {
    await connection.dropDatabase();
    await connection.close();
  }
});
