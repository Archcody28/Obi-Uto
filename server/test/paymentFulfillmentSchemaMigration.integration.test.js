const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { migratePaymentFulfillmentSchema } = require("../scripts/migrate_payment_fulfillment_schema");

test("controlled payment schema migration replaces only the known Stage 1 index and is resumable", async (t) => {
  const uri = process.env.PAYMENT_TEST_MONGO_URI;
  if (!uri) {
    t.skip("PAYMENT_TEST_MONGO_URI is not configured");
    return;
  }

  const connection = await mongoose.createConnection(uri, {
    dbName: "obiuto_payment_schema_migration_test",
  }).asPromise();

  try {
    await connection.dropDatabase();
    const db = connection.db;
    await db.createCollection("payments");
    await db.createCollection("usersubscriptions");

    const subscriptions = db.collection("usersubscriptions");
    const paymentId = new mongoose.Types.ObjectId();
    await subscriptions.insertMany([
      { userId: new mongoose.Types.ObjectId() },
      { userId: new mongoose.Types.ObjectId(), paymentId: null },
      { userId: new mongoose.Types.ObjectId(), paymentId },
    ]);
    await subscriptions.createIndex(
      { paymentId: 1 },
      { unique: true, sparse: true, name: "uniq_subscription_payment" }
    );

    await assert.rejects(
      migratePaymentFulfillmentSchema({ db, writersQuiesced: false, logger: { log() {} } }),
      /writers must be confirmed quiesced/i
    );

    await migratePaymentFulfillmentSchema({
      db,
      writersQuiesced: true,
      logger: { log() {} },
    });

    const subscriptionIndexes = await subscriptions.listIndexes().toArray();
    const subscriptionIndex = subscriptionIndexes.find((index) => index.name === "uniq_subscription_payment");
    assert.ok(subscriptionIndex);
    assert.equal(subscriptionIndex.unique, true);
    assert.equal(subscriptionIndex.sparse, undefined);
    assert.deepEqual(subscriptionIndex.partialFilterExpression, { paymentId: { $type: "objectId" } });

    // Legacy missing/null values remain valid, while array-valued references
    // are rejected by the collection validator.
    await subscriptions.insertOne({ userId: new mongoose.Types.ObjectId(), paymentId: null });
    await subscriptions.insertOne({ userId: new mongoose.Types.ObjectId() });
    await assert.rejects(
      subscriptions.insertOne({ userId: new mongoose.Types.ObjectId(), paymentId: [new mongoose.Types.ObjectId()] })
    );

    const fulfillments = db.collection("paymentfulfillments");
    await assert.rejects(
      fulfillments.insertOne({ operationId: new mongoose.Types.ObjectId() })
    );
    await assert.rejects(
      fulfillments.insertOne({
        paymentId: [new mongoose.Types.ObjectId()],
        operationId: new mongoose.Types.ObjectId(),
      })
    );

    await fulfillments.insertOne({
      paymentId: new mongoose.Types.ObjectId(),
      operationId: new mongoose.Types.ObjectId(),
    });

    // Re-running verifies existing validators and index definitions without
    // dropping the target index or duplicating the validator.
    await migratePaymentFulfillmentSchema({
      db,
      writersQuiesced: true,
      logger: { log() {} },
    });

    const paymentIndexes = await db.collection("payments").listIndexes().toArray();
    assert.ok(paymentIndexes.some((index) => index.name === "idx_payment_status"));
    assert.ok(paymentIndexes.some((index) => index.name === "idx_payment_status_id"));
    const workerState = await db.collection("paymentfulfillmentworkerstates").findOne({ _id: "global" });
    assert.ok(Array.isArray(workerState.activeRetryClaims));
    assert.ok(Array.isArray(workerState.retryAttemptTimestamps));
    const finalFulfillmentIndexes = await fulfillments.listIndexes().toArray();
    assert.ok(finalFulfillmentIndexes.some((index) => index.name === "uniq_payment_fulfillment_payment" && index.unique));
    assert.ok(finalFulfillmentIndexes.some((index) => index.name === "uniq_payment_fulfillment_operation" && index.unique));
    assert.ok(finalFulfillmentIndexes.some((index) => index.name === "idx_payment_fulfillment_status_lease"));
    assert.ok(finalFulfillmentIndexes.some((index) => index.name === "idx_payment_fulfillment_status_retry"));
    assert.ok(finalFulfillmentIndexes.some((index) => index.name === "idx_payment_fulfillment_status_reconcile"));
  } finally {
    await connection.dropDatabase();
    await connection.close();
  }
});
