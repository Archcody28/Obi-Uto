const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const mongoUri = process.env.PAYMENT_TEST_MONGO_URI;
const integration = test.describe("MongoDB replica-set payment fulfillment", { skip: !mongoUri });

integration("commits one coin credit under concurrent fulfillment and recovers on replay", async () => {
  const connection = await mongoose.createConnection(mongoUri, {
    dbName: "obiuto_payment_fulfillment_test",
    serverSelectionTimeoutMS: 10000,
  }).asPromise();

  try {
    assert.equal(connection.client.topology?.description?.type, "ReplicaSetWithPrimary",
      "payment fulfillment integration tests require a replica-set primary");

    const Payment = connection.model("Payment", require("../src/models/Payment").schema);
    const PaymentEffect = connection.model("PaymentEffect", require("../src/models/PaymentEffect").schema);
    const UserCoinWallet = connection.model("UserCoinWallet", require("../src/models/UserCoinWallet").schema);
    const UserSubscription = connection.model("UserSubscription", require("../src/models/UserSubscription").schema);
    const SubscriptionPlan = connection.model("SubscriptionPlan", require("../src/models/SubscriptionPlan").schema);
    const User = connection.model("User", require("../src/models/User").schema);
    const createFulfillmentService = require("../src/services/paymentFulfillmentService");

    await Promise.all([
      PaymentEffect.collection.createIndex({ paymentId: 1, effectType: 1 }, { unique: true, name: "uniq_payment_effect" }),
      UserCoinWallet.collection.createIndex({ userId: 1 }, { unique: true, name: "uniq_wallet_user" }),
      UserSubscription.collection.createIndex({ paymentId: 1 }, { unique: true, sparse: true, name: "uniq_subscription_payment" }),
    ]);

    const userId = new mongoose.Types.ObjectId();
    const paymentId = new mongoose.Types.ObjectId();
    await User.create({ _id: userId, name: "Integration User", email: userId + "@example.test", password: "test-only" });
    const payment = await Payment.create({
      _id: paymentId, userId, amount: 1000, reference: "integration_" + paymentId,
      status: "pending", paymentType: "coins", coinsPurchased: 250,
    });

    const fulfill = createFulfillmentService({
      mongoose: connection, Payment, PaymentEffect, UserSubscription, SubscriptionPlan, UserCoinWallet, User,
    });

    const outcomes = await Promise.allSettled([fulfill(payment), fulfill(payment)]);
    assert.ok(outcomes.some((outcome) => outcome.status === "fulfilled"),
      "at least one concurrent fulfillment must commit");

    // A retry after any transaction race must observe the durable effect, not credit again.
    await fulfill(payment);

    const wallet = await UserCoinWallet.findOne({ userId }).lean();
    const effects = await PaymentEffect.countDocuments({ paymentId, effectType: "coin_credit" });
    const persistedPayment = await Payment.findById(paymentId).lean();

    assert.equal(wallet.coins, 250);
    assert.equal(wallet.totalPurchased, 250);
    assert.equal(effects, 1);
    assert.equal(persistedPayment.status, "success");
  } finally {
    await connection.dropDatabase();
    await connection.close();
  }
});
