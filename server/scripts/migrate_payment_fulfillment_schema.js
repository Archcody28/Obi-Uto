require("dotenv").config();
const mongoose = require("mongoose");

const PAGE_SIZE = 250;
const DUPLICATE_SAMPLE_LIMIT = 10;

function same(valueA, valueB) {
  return JSON.stringify(valueA) === JSON.stringify(valueB);
}

async function ensureCollection(db, name) {
  const existing = await db.listCollections({ name }, { nameOnly: false }).next();
  if (existing) return existing;
  await db.createCollection(name);
  return await db.listCollections({ name }, { nameOnly: false }).next();
}

async function assertNoArrayValues(collection, collectionName, fieldName) {
  const expression = { $expr: { $eq: [{ $type: `$${fieldName}` }, "array"] } };
  let lastId = null;
  while (true) {
    const filter = lastId
      ? { $and: [{ _id: { $gt: lastId } }, expression] }
      : expression;
    const page = await collection
      .find(filter, { projection: { _id: 1 } })
      .sort({ _id: 1 })
      .limit(PAGE_SIZE)
      .toArray();
    if (page.length === 0) return;
    throw new Error(
      `Payment schema migration preflight failed: array-valued ${collectionName}.${fieldName} found (sample _id ${page[0]._id}). Resolve it manually; no index changes were made.`
    );
  }
}

async function assertAllowedTypes(collection, collectionName, fieldName, allowedTypes) {
  const invalid = await collection.findOne({
    $expr: {
      $not: [{
        $in: [{ $type: `$${fieldName}` }, allowedTypes],
      }],
    },
  }, { projection: { _id: 1 } });
  if (invalid) {
    throw new Error(
      `Payment schema migration preflight failed: invalid ${collectionName}.${fieldName} type at _id ${invalid._id}. Resolve it manually; no index changes were made.`
    );
  }
}

async function assertNoDuplicateObjectIds(collection, collectionName, fieldName) {
  const cursor = collection.aggregate([
    { $match: { $expr: { $eq: [{ $type: `$${fieldName}` }, "objectId"] } } },
    { $group: { _id: `$${fieldName}`, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $project: { _id: 1, count: 1 } },
  ], { allowDiskUse: true, batchSize: 100 });

  let duplicateGroups = 0;
  const samples = [];
  for await (const duplicate of cursor) {
    duplicateGroups += 1;
    if (samples.length < DUPLICATE_SAMPLE_LIMIT) samples.push(duplicate);
  }
  if (duplicateGroups) {
    throw new Error(
      `Payment schema migration preflight failed: ${duplicateGroups} duplicate ${collectionName}.${fieldName} groups found. Resolve manually; no index changes were made. Samples: ${JSON.stringify(samples)}`
    );
  }
}

function containsJsonSchema(node, expectedSchema) {
  if (!node || typeof node !== "object") return false;
  if (node.$jsonSchema && same(node.$jsonSchema, expectedSchema)) return true;
  return Object.values(node).some((value) => containsJsonSchema(value, expectedSchema));
}

async function installValidator(db, collectionName, expectedSchema) {
  const info = await db.listCollections({ name: collectionName }, { nameOnly: false }).next();
  const current = info?.options?.validator;
  if (containsJsonSchema(current, expectedSchema.$jsonSchema)) return;

  const validator = current ? { $and: [current, expectedSchema] } : expectedSchema;
  await db.command({
    collMod: collectionName,
    validator,
    validationLevel: info?.options?.validationLevel || "strict",
    validationAction: info?.options?.validationAction || "error",
  });
}

function indexesForKey(indexes, key) {
  return indexes.filter((index) => same(index.key, key));
}

async function ensureIndex(collection, collectionName, key, options) {
  const indexes = await collection.listIndexes().toArray();
  const matching = indexesForKey(indexes, key);
  if (matching.length) {
    const valid = matching.length === 1 && matching.find((index) =>
      Boolean(index.unique) === Boolean(options.unique) &&
      Boolean(index.sparse) === Boolean(options.sparse) &&
      same(index.partialFilterExpression || null, options.partialFilterExpression || null)
    );
    if (valid) return;
    throw new Error(
      `Unexpected existing index for ${collectionName} ${JSON.stringify(key)}. Inspect listIndexes and resolve manually; migration will not drop it.`
    );
  }
  await collection.createIndex(key, options);
}

async function ensureSubscriptionPaymentIndex(subscriptions) {
  const key = { paymentId: 1 };
  const indexes = indexesForKey(await subscriptions.listIndexes().toArray(), key);
  const target = indexes.find((index) =>
    index.unique === true &&
    !index.sparse &&
    same(index.partialFilterExpression, { paymentId: { $type: "objectId" } })
  );
  if (target && indexes.length === 1) return;
  if (target && indexes.length !== 1) {
    throw new Error("Multiple UserSubscription.paymentId indexes exist; manual index reconciliation is required.");
  }

  if (indexes.length) {
    const legacy = indexes.length === 1 && indexes[0].name === "uniq_subscription_payment" &&
      indexes[0].unique === true && indexes[0].sparse === true &&
      !indexes[0].partialFilterExpression;
    if (!legacy) {
      throw new Error(
        "Unexpected UserSubscription.paymentId index definition. Only the exact Stage 1 sparse unique index may be replaced by this migration."
      );
    }
    // Replace only the exact known Stage 1 index. Payment writers must remain
    // quiesced through the drop/create interval.
    await subscriptions.dropIndex("uniq_subscription_payment");
  }

  await subscriptions.createIndex(key, {
    unique: true,
    partialFilterExpression: { paymentId: { $type: "objectId" } },
    name: "uniq_subscription_payment",
  });
}

async function migratePaymentFulfillmentSchema({ db, writersQuiesced = false, logger = console }) {
  if (writersQuiesced !== true) {
    throw new Error("Refusing payment schema migration: Payment writers must be confirmed quiesced.");
  }
  if (!db) throw new Error("A connected MongoDB database handle is required.");

  const paymentsInfo = await db.listCollections({ name: "payments" }, { nameOnly: false }).next();
  if (!paymentsInfo) {
    throw new Error("Payment Stage 1 collection contract is missing. Run and verify the Stage 1 controlled migration first.");
  }
  await ensureCollection(db, "usersubscriptions");
  await ensureCollection(db, "paymentfulfillments");
  await ensureCollection(db, "paymentfulfillmentworkerstates");
  await db.collection("paymentfulfillmentworkerstates").updateOne(
    { _id: "global" },
    { $setOnInsert: { activeRetryClaims: [], retryAttemptTimestamps: [], createdAt: new Date(), updatedAt: new Date() } },
    { upsert: true }
  );

  const payments = db.collection("payments");
  const subscriptions = db.collection("usersubscriptions");
  const fulfillments = db.collection("paymentfulfillments");

  // Read-only preflight. Arrays are detected separately because the query
  // predicate used by the partial index also matches arrays containing ObjectIds.
  await assertNoArrayValues(subscriptions, "usersubscriptions", "paymentId");
  await assertAllowedTypes(subscriptions, "usersubscriptions", "paymentId", ["missing", "null", "objectId"]);
  await assertNoDuplicateObjectIds(subscriptions, "usersubscriptions", "paymentId");

  await assertNoArrayValues(fulfillments, "paymentfulfillments", "paymentId");
  await assertNoArrayValues(fulfillments, "paymentfulfillments", "operationId");
  await assertAllowedTypes(fulfillments, "paymentfulfillments", "paymentId", ["objectId"]);
  await assertAllowedTypes(fulfillments, "paymentfulfillments", "operationId", ["objectId"]);
  await assertNoDuplicateObjectIds(fulfillments, "paymentfulfillments", "paymentId");
  await assertNoDuplicateObjectIds(fulfillments, "paymentfulfillments", "operationId");

  const subscriptionValidator = {
    $jsonSchema: {
      bsonType: "object",
      properties: {
        paymentId: { bsonType: ["objectId", "null"] },
      },
    },
  };
  const fulfillmentValidator = {
    $jsonSchema: {
      bsonType: "object",
      required: ["paymentId", "operationId"],
      properties: {
        paymentId: { bsonType: "objectId" },
        operationId: { bsonType: "objectId" },
      },
    },
  };

  await installValidator(db, "usersubscriptions", subscriptionValidator);
  await installValidator(db, "paymentfulfillments", fulfillmentValidator);

  await ensureSubscriptionPaymentIndex(subscriptions);
  await ensureIndex(
    fulfillments,
    "paymentfulfillments",
    { paymentId: 1 },
    { unique: true, name: "uniq_payment_fulfillment_payment" }
  );
  await ensureIndex(
    fulfillments,
    "paymentfulfillments",
    { operationId: 1 },
    { unique: true, name: "uniq_payment_fulfillment_operation" }
  );
  await ensureIndex(payments, "payments", { status: 1 }, { name: "idx_payment_status" });
  await ensureIndex(payments, "payments", { status: 1, _id: 1 }, { name: "idx_payment_status_id" });
  await ensureIndex(fulfillments, "paymentfulfillments", { status: 1 }, { name: "idx_payment_fulfillment_status" });
  await ensureIndex(
    fulfillments,
    "paymentfulfillments",
    { status: 1, leaseExpiresAt: 1 },
    { name: "idx_payment_fulfillment_status_lease" }
  );  await ensureIndex(
    fulfillments,
    "paymentfulfillments",
    { status: 1, nextAttemptAt: 1 },
    { name: "idx_payment_fulfillment_status_retry" }
  );  await ensureIndex(
    fulfillments,
    "paymentfulfillments",
    { status: 1, reconciledAt: 1, createdAt: 1 },
    { name: "idx_payment_fulfillment_status_reconcile" }
  );

  const subscriptionIndexes = await subscriptions.listIndexes().toArray();
  const subscriptionPaymentIndex = indexesForKey(subscriptionIndexes, { paymentId: 1 }).find((index) =>
    index.unique === true &&
    same(index.partialFilterExpression, { paymentId: { $type: "objectId" } })
  );
  const fulfillmentIndexes = await fulfillments.listIndexes().toArray();
  const fulfillmentPaymentIndex = indexesForKey(fulfillmentIndexes, { paymentId: 1 }).find((index) => index.unique === true && !index.partialFilterExpression);
  const operationIndex = indexesForKey(fulfillmentIndexes, { operationId: 1 }).find((index) => index.unique === true && !index.partialFilterExpression);
  const paymentIndexes = await payments.listIndexes().toArray();
  const paymentStatusIndex = indexesForKey(paymentIndexes, { status: 1 }).find((index) =>
    !index.unique && !index.sparse && !index.partialFilterExpression
  );
  const paymentStatusIdIndex = indexesForKey(paymentIndexes, { status: 1, _id: 1 }).find((index) =>
    !index.unique && !index.sparse && !index.partialFilterExpression
  );
  const fulfillmentStatusIndex = indexesForKey(fulfillmentIndexes, { status: 1 }).find((index) =>
    !index.unique && !index.sparse && !index.partialFilterExpression
  );
  const fulfillmentLeaseIndex = indexesForKey(fulfillmentIndexes, { status: 1, leaseExpiresAt: 1 }).find((index) =>
    !index.unique && !index.sparse && !index.partialFilterExpression
  );  const fulfillmentRetryIndex = indexesForKey(fulfillmentIndexes, { status: 1, nextAttemptAt: 1 }).find((index) =>
    !index.unique && !index.sparse && !index.partialFilterExpression
  );  const fulfillmentReconcileIndex = indexesForKey(fulfillmentIndexes, { status: 1, reconciledAt: 1, createdAt: 1 }).find((index) =>
    !index.unique && !index.sparse && !index.partialFilterExpression
  );
  const subscriptionInfo = await db.listCollections({ name: "usersubscriptions" }, { nameOnly: false }).next();
  const fulfillmentInfo = await db.listCollections({ name: "paymentfulfillments" }, { nameOnly: false }).next();
  const workerState = await db.collection("paymentfulfillmentworkerstates").findOne({ _id: "global" });
  if (!Array.isArray(workerState?.activeRetryClaims) || !Array.isArray(workerState?.retryAttemptTimestamps)) {
    throw new Error("Payment fulfillment global retry limiter state is missing or invalid.");
  }
  if (
    !subscriptionPaymentIndex ||
    !fulfillmentPaymentIndex ||
    !operationIndex ||
    !paymentStatusIndex ||
    !paymentStatusIdIndex ||
    !fulfillmentStatusIndex ||
    !fulfillmentLeaseIndex ||
    !fulfillmentRetryIndex ||
    !fulfillmentReconcileIndex ||
    !containsJsonSchema(subscriptionInfo?.options?.validator, subscriptionValidator.$jsonSchema) ||
    !containsJsonSchema(fulfillmentInfo?.options?.validator, fulfillmentValidator.$jsonSchema)
  ) {
    throw new Error("Payment fulfillment schema migration postflight verification failed.");
  }

  logger.log("Payment fulfillment schema indexes and validators verified.");
  logger.log("Schema migration only; runtime worker activation occurs in application code after startup contract verification.");
}

async function main() {
  if (process.env.PAYMENT_WRITERS_QUIESCED !== "true") {
    throw new Error("Set PAYMENT_WRITERS_QUIESCED=true only after all Payment writers are stopped.");
  }
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
  await mongoose.connect(process.env.MONGO_URI);
  try {
    await migratePaymentFulfillmentSchema({
      db: mongoose.connection.db,
      writersQuiesced: true,
    });
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch(async (error) => {
    console.error("Payment fulfillment schema migration failed:", error.message);
    try { await mongoose.disconnect(); } catch (_error) { /* preserve migration error */ }
    process.exitCode = 1;
  });
}

module.exports = { migratePaymentFulfillmentSchema };
