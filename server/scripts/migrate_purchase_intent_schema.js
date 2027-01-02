require("dotenv").config();
const mongoose = require("mongoose");

async function migratePurchaseIntentSchema({ db, writersQuiesced = false, logger = console }) {
  if (writersQuiesced !== true) {
    throw new Error("Refusing PurchaseIntent migration: Payment writers must be confirmed quiesced.");
  }
  if (!db) throw new Error("A connected MongoDB database handle is required.");

  const info = await db.listCollections({ name: "purchaseintents" }, { nameOnly: false }).next();
  if (!info) await db.createCollection("purchaseintents");
  const collection = db.collection("purchaseintents");

  const malformed = await collection.findOne({
    $or: [
      { userId: { $not: { $type: "objectId" } } },
      { paymentId: { $not: { $type: "objectId" } } },
      { requestId: { $not: { $type: "string" } } },
      { reference: { $not: { $type: "string" } } },
    ],
  });
  if (malformed) {
    throw new Error("PurchaseIntent migration preflight failed: malformed identity fields exist. Resolve manually before migration.");
  }

  const duplicateRequests = await collection.aggregate([
    { $group: { _id: { userId: "$userId", paymentType: "$paymentType", requestId: "$requestId" }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 5 },
  ]).toArray();
  const duplicatePayments = await collection.aggregate([
    { $group: { _id: "$paymentId", count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 5 },
  ]).toArray();
  if (duplicateRequests.length || duplicatePayments.length) {
    throw new Error("PurchaseIntent migration preflight failed: duplicate identities exist. Resolve manually before migration.");
  }

  const validator = {
    $jsonSchema: {
      bsonType: "object",
      required: ["userId", "requestId", "paymentId", "paymentType", "amount", "currency", "reference", "purchaseSnapshot", "status"],
      properties: {
        userId: { bsonType: "objectId" },
        requestId: { bsonType: "string", minLength: 8, maxLength: 128 },
        paymentId: { bsonType: "objectId" },
        paymentType: { enum: ["subscription", "coins"] },
        amount: { bsonType: ["int", "long", "double", "decimal"], minimum: 0 },
        currency: { enum: ["NGN"] },
        reference: { bsonType: "string", minLength: 1 },
        purchaseSnapshot: { bsonType: "object" },
        status: { enum: ["prepared", "payment_created", "initialization_attempting", "initialized", "uncertain", "completed", "manual_review"] },
      },
    },
  };
  const current = info?.options?.validator;
  const currentHasSchema = (node) => {
    if (!node || typeof node !== "object") return false;
    if (JSON.stringify(node.$jsonSchema) === JSON.stringify(validator.$jsonSchema)) return true;
    return Object.values(node).some(currentHasSchema);
  };
  if (!currentHasSchema(current)) {
    await db.command({
      collMod: "purchaseintents",
      validator: current ? { $and: [current, validator] } : validator,
      validationLevel: info?.options?.validationLevel || "strict",
      validationAction: info?.options?.validationAction || "error",
    });
  }

  const expected = [
    [{ userId: 1, paymentType: 1, requestId: 1 }, { unique: true, name: "uniq_purchase_intent_request" }],
    [{ paymentId: 1 }, { unique: true, name: "uniq_purchase_intent_payment" }],
    [{ status: 1, statusUpdatedAt: 1 }, { name: "idx_purchase_intent_status" }],
  ];
  for (const [key, options] of expected) {
    const indexes = (await collection.listIndexes().toArray()).filter((index) => JSON.stringify(index.key) === JSON.stringify(key));
    if (indexes.length) {
      if (indexes.length !== 1 || Boolean(indexes[0].unique) !== Boolean(options.unique)) {
        throw new Error("Unexpected PurchaseIntent index " + JSON.stringify(key) + "; manual reconciliation required.");
      }
    } else {
      await collection.createIndex(key, options);
    }
  }
  logger.log("PurchaseIntent validator and indexes verified.");
}

async function main() {
  if (process.env.PAYMENT_WRITERS_QUIESCED !== "true") throw new Error("Set PAYMENT_WRITERS_QUIESCED=true only after all Payment writers are stopped.");
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
  await mongoose.connect(process.env.MONGO_URI);
  try {
    await migratePurchaseIntentSchema({ db: mongoose.connection.db, writersQuiesced: true });
  } finally {
    await mongoose.disconnect();
  }
}
if (require.main === module) {
  main().catch(async (error) => {
    console.error("PurchaseIntent migration failed:", error.message);
    try { await mongoose.disconnect(); } catch (_error) {}
    process.exitCode = 1;
  });
}
module.exports = { migratePurchaseIntentSchema };
