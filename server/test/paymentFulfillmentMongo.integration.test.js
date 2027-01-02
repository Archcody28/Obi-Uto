const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const mongoUri = process.env.PAYMENT_TEST_MONGO_URI;

test("MongoDB replica-set payment fulfillment commits one coin credit under concurrency and replay", { skip: !mongoUri }, async () => {
  const connection = await mongoose.createConnection(mongoUri, {
    dbName: "obiuto_payment_fulfillment_test",
    serverSelectionTimeoutMS: 10000,
  }).asPromise();

  try {
    assert.equal(connection.client.topology?.description?.type, "ReplicaSetWithPrimary",
      "payment fulfillment integration tests require a replica-set primary");

    const Payment = connection.model("Payment", require("../src/models/Payment").schema);
    const PaymentEffect = connection.model("PaymentEffect", require("../src/models/PaymentEffect").schema);
    const PaymentFulfillment = connection.model("PaymentFulfillment", require("../src/models/PaymentFulfillment").schema);
    const PurchaseIntent = connection.model("PurchaseIntent", require("../src/models/PurchaseIntent").schema);
    const UserCoinWallet = connection.model("UserCoinWallet", require("../src/models/UserCoinWallet").schema);
    const UserSubscription = connection.model("UserSubscription", require("../src/models/UserSubscription").schema);
    const SubscriptionPlan = connection.model("SubscriptionPlan", require("../src/models/SubscriptionPlan").schema);
    const User = connection.model("User", require("../src/models/User").schema);
    const createPaymentFulfillmentService = require("../src/services/paymentFulfillmentService");

    await Promise.all([
      PaymentEffect.collection.createIndex({ paymentId: 1, effectType: 1 }, { unique: true, name: "uniq_payment_effect" }),
      PaymentFulfillment.collection.createIndex({ paymentId: 1 }, { unique: true, name: "uniq_payment_fulfillment_payment" }),
      PaymentFulfillment.collection.createIndex({ operationId: 1 }, { unique: true, name: "uniq_payment_fulfillment_operation" }),
      UserCoinWallet.collection.createIndex({ userId: 1 }, { unique: true, name: "uniq_wallet_user" }),
      UserSubscription.collection.createIndex({ paymentId: 1 }, { unique: true, sparse: true, name: "uniq_subscription_payment" }),
    ]);

    const userId = new mongoose.Types.ObjectId();
    const paymentId = new mongoose.Types.ObjectId();
    await User.create({ _id: userId, name: "Integration User", email: userId + "@example.test", password: "test-only" });
    const purchaseIntent = await PurchaseIntent.create({
      userId,
      requestId: "integration-purchase-" + paymentId,
      paymentId,
      paymentType: "coins",
      amount: 1000,
      currency: "NGN",
      coinsPurchased: 250,
      reference: "integration_" + paymentId,
      purchaseSnapshot: { productType: "coins", coinsPurchased: 250, amount: 1000, currency: "NGN" },
      status: "initialized",
    });
    const payment = await Payment.create({
      _id: paymentId, userId, purchaseIntentId: purchaseIntent._id,
      amount: 1000, reference: "integration_" + paymentId,
      status: "pending", paymentType: "coins", coinsPurchased: 250,
    });

    await PaymentFulfillment.create({
      paymentId,
      operationId: new mongoose.Types.ObjectId(),
      paymentType: "coins",
      amount: 1000,
      currency: "NGN",
      coinsPurchased: 250,
      reference: payment.reference,
      status: "pending",
    });
    const fulfill = createPaymentFulfillmentService({
      mongoose: connection, Payment, PaymentEffect, PaymentFulfillment, PurchaseIntent, UserSubscription, SubscriptionPlan, UserCoinWallet, User,
    });

    const outcomes = await Promise.allSettled([fulfill(payment), fulfill(payment)]);
    assert.ok(outcomes.some((outcome) => outcome.status === "fulfilled"),
      "at least one concurrent fulfillment must commit");

    await fulfill(payment);

    const wallet = await UserCoinWallet.findOne({ userId }).lean();
    const effects = await PaymentEffect.countDocuments({ paymentId, effectType: "coin_credit" });
    const persistedPayment = await Payment.findById(paymentId).lean();

    assert.equal(wallet?.coins, 250);
    assert.equal(wallet?.totalPurchased, 250);
    assert.equal(effects, 1);
    assert.equal(persistedPayment.status, "success");
    assert.equal((await PurchaseIntent.findById(purchaseIntent._id).lean()).status, "completed");
    const durableWork = await PaymentFulfillment.findOne({ paymentId }).lean();
    assert.ok(wallet.appliedCreditOperations.some((id) => String(id) === String(durableWork.operationId)));
    assert.equal(durableWork.status, "completed");
    assert.ok(durableWork.completedAt);

    // A subscription fulfillment must atomically persist its subscription,
    // premium account state, effect ledger, and successful payment status.
    const subscriptionUserId = new mongoose.Types.ObjectId();
    await User.create({
      _id: subscriptionUserId,
      name: "Subscription Integration User",
      email: subscriptionUserId + "@example.test",
      password: "test-only",
    });
    const plan = await SubscriptionPlan.create({
      name: "Integration Premium",
      code: "integration_" + subscriptionUserId,
      price: 1000,
      durationDays: 30,
      active: true,
    });
    const subscriptionPayment = await Payment.create({
      userId: subscriptionUserId,
      subscriptionId: plan._id,
      amount: 1000,
      reference: "integration_subscription_" + subscriptionUserId,
      status: "pending",
      paymentType: "subscription",
    });
    await PaymentFulfillment.create({
      paymentId: subscriptionPayment._id,
      operationId: new mongoose.Types.ObjectId(),
      paymentType: "subscription",
      amount: 1000,
      currency: "NGN",
      planId: plan._id,
      reference: subscriptionPayment.reference,
      status: "pending",
    });
    await fulfill(subscriptionPayment);
    await fulfill(subscriptionPayment);
    assert.equal(await UserSubscription.countDocuments({ paymentId: subscriptionPayment._id }), 1);
    assert.equal((await User.findById(subscriptionUserId).lean()).subscription, "premium");
    assert.equal(await PaymentEffect.countDocuments({
      paymentId: subscriptionPayment._id,
      effectType: "subscription_activation",
    }), 1);
    assert.equal((await Payment.findById(subscriptionPayment._id).lean()).status, "success");

    // Force a failure after the wallet and effect writes have both occurred
    // inside the transaction. Neither write nor payment success may survive.
    const rollbackUserId = new mongoose.Types.ObjectId();
    await User.create({
      _id: rollbackUserId,
      name: "Rollback Integration User",
      email: rollbackUserId + "@example.test",
      password: "test-only",
    });
    const rollbackPayment = await Payment.create({
      userId: rollbackUserId,
      amount: 1000,
      reference: "integration_rollback_" + rollbackUserId,
      status: "pending",
      paymentType: "coins",
      coinsPurchased: 75,
    });
    await PaymentFulfillment.create({
      paymentId: rollbackPayment._id,
      operationId: new mongoose.Types.ObjectId(),
      paymentType: "coins",
      amount: 1000,
      currency: "NGN",
      coinsPurchased: 75,
      reference: rollbackPayment.reference,
      status: "pending",
    });
    const failingPaymentEffect = {
      findOne: (...args) => PaymentEffect.findOne(...args),
      create: async (...args) => {
        await PaymentEffect.create(...args);
        throw new Error("simulated post-ledger failure");
      },
    };
    const rollbackFulfill = createPaymentFulfillmentService({
      mongoose: connection,
      Payment,
      PaymentEffect: failingPaymentEffect,
      PaymentFulfillment,
      UserSubscription,
      SubscriptionPlan,
      UserCoinWallet,
      User,
    });
    await assert.rejects(rollbackFulfill(rollbackPayment), /simulated post-ledger failure/);
    assert.equal(await UserCoinWallet.countDocuments({ userId: rollbackUserId }), 0);
    assert.equal(await PaymentEffect.countDocuments({ paymentId: rollbackPayment._id }), 0);
    assert.equal((await Payment.findById(rollbackPayment._id).lean()).status, "pending");
    assert.equal((await PaymentFulfillment.findOne({ paymentId: rollbackPayment._id }).lean()).status, "pending");

    // A worker holding an obsolete claim generation must not commit a financial effect.
    const staleUserId = new mongoose.Types.ObjectId();
    const stalePayment = await Payment.create({
      userId: staleUserId,
      amount: 1000,
      reference: "integration_stale_claim_" + staleUserId,
      status: "pending",
      paymentType: "coins",
      coinsPurchased: 90,
    });
    await PaymentFulfillment.create({
      paymentId: stalePayment._id,
      operationId: new mongoose.Types.ObjectId(),
      paymentType: "coins",
      amount: 1000,
      currency: "NGN",
      coinsPurchased: 90,
      reference: stalePayment.reference,
      status: "in_progress",
      claimGeneration: 5,
      claimedBy: "new-worker",
    });
    await assert.rejects(
      fulfill(stalePayment, { fulfillmentClaim: { claimGeneration: 4, claimedBy: "old-worker" } }),
      /work item is missing or not eligible/
    );
    assert.equal(await UserCoinWallet.countDocuments({ userId: staleUserId }), 0);
    assert.equal(await PaymentEffect.countDocuments({ paymentId: stalePayment._id }), 0);
    assert.equal((await Payment.findById(stalePayment._id).lean()).status, "pending");
  } finally {
    await connection.dropDatabase();
    await connection.close();
  }
});
