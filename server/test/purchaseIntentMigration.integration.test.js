const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { migratePurchaseIntentSchema } = require("../scripts/migrate_purchase_intent_schema");

test("PurchaseIntent migration is guarded, creates required indexes and is resumable", async (t) => {
  const uri = process.env.PAYMENT_TEST_MONGO_URI;
  if (!uri) return t.skip("PAYMENT_TEST_MONGO_URI is not configured");
  const connection = await mongoose.createConnection(uri, { dbName: "obiuto_purchase_intent_migration_test" }).asPromise();
  try {
    await connection.dropDatabase();
    const db = connection.db;
    await db.createCollection("payments");
    await assert.rejects(
      migratePurchaseIntentSchema({ db, writersQuiesced: false, logger: { log() {} } }),
      /writers must be confirmed quiesced/i
    );
    await migratePurchaseIntentSchema({ db, writersQuiesced: true, logger: { log() {} } });
    const collection = db.collection("purchaseintents");
    const userId = new mongoose.Types.ObjectId();
    const paymentId = new mongoose.Types.ObjectId();
    await collection.insertOne({
      userId, paymentId, requestId: "purchase-request-123", paymentType: "coins",
      amount: 2000, currency: "NGN", coinsPurchased: 250, reference: "uto_coins_test",
      purchaseSnapshot: { coinsPurchased: 250 }, status: "prepared", statusUpdatedAt: new Date(),
    });
    await assert.rejects(collection.insertOne({
      userId, paymentId: new mongoose.Types.ObjectId(), requestId: "purchase-request-123",
      paymentType: "coins", amount: 2000, currency: "NGN", reference: "duplicate",
      purchaseSnapshot: {}, status: "prepared",
    }));
    await migratePurchaseIntentSchema({ db, writersQuiesced: true, logger: { log() {} } });
    const paymentIndexes = await db.collection("payments").listIndexes().toArray();
    assert.ok(paymentIndexes.some((index) => index.name === "uniq_payment_purchase_intent" && index.unique && index.sparse));
    const indexes = await collection.listIndexes().toArray();
    assert.ok(indexes.some((index) => index.name === "uniq_purchase_intent_request" && index.unique));
    assert.ok(indexes.some((index) => index.name === "uniq_purchase_intent_payment" && index.unique));
  } finally {
    await connection.dropDatabase();
    await connection.close();
  }
});
