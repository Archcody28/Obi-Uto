require("dotenv").config();
const mongoose = require("mongoose");

const INDEX_NAME = "uniq_payment_request_user_type";

async function migrate() {
  if (process.env.PAYMENT_WRITERS_QUIESCED !== "true") {
    throw new Error(
      "Refusing to migrate: set PAYMENT_WRITERS_QUIESCED=true only after all Payment writers are stopped."
    );
  }
  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI is required.");
  }

  await mongoose.connect(process.env.MONGO_URI);
  try {
    const db = mongoose.connection.db;
    const collectionName = "payments";
    const existingCollection = await db
      .listCollections({ name: collectionName }, { nameOnly: false })
      .next();

    if (!existingCollection) {
      await db.createCollection(collectionName);
    }

    const payments = db.collection(collectionName);

    const malformed = await payments.findOne({
      requestId: { $exists: true, $not: { $type: "string" } },
    });
    const invalidLength = await payments.findOne({
      requestId: { $type: "string", $not: /^.{8,128}$/ },
    });
    if (malformed || invalidLength) {
      throw new Error(
        "Payment migration preflight failed: a record has a malformed requestId. Resolve it manually; no index was created."
      );
    }

    const missingReference = await payments.findOne({
      reference: { $not: { $type: "string" } },
    });
    const duplicateReferences = await payments.aggregate([
      { $match: { reference: { $type: "string" } } },
      { $group: { _id: "$reference", count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 10 },
    ]).toArray();
    if (missingReference || duplicateReferences.length) {
      throw new Error(
        "Payment migration preflight failed: missing or duplicate payment references exist. Resolve them manually; no index was created."
      );
    }

    const duplicates = await payments.aggregate([
      { $match: { requestId: { $type: "string" } } },
      {
        $group: {
          _id: {
            requestId: "$requestId",
            userId: "$userId",
            paymentType: "$paymentType",
          },
          count: { $sum: 1 },
          paymentIds: { $push: "$_id" },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $limit: 20 },
    ]).toArray();

    if (duplicates.length) {
      throw new Error(
        "Payment migration preflight failed: duplicate requestId/userId/paymentType keys exist. Resolve them manually; no index was created. Sample: " +
        JSON.stringify(duplicates)
      );
    }

    const validator = {
      $jsonSchema: {
        bsonType: "object",
        properties: {
          requestId: {
            bsonType: "string",
            minLength: 8,
            maxLength: 128,
          },
          initializationStatus: {
            enum: ["not_started", "attempting", "initialized", "uncertain", "rejected"],
          },
          initializationAttemptedAt: { bsonType: ["date", "null"] },
          initializedAt: { bsonType: ["date", "null"] },
          initializationError: { bsonType: ["string", "null"], maxLength: 500 },
          authorizationUrl: { bsonType: ["string", "null"] },
          accessCode: { bsonType: ["string", "null"] },
        },
      },
    };

    const currentValidator = existingCollection?.options?.validator;
    const combinedValidator = currentValidator
      ? { $and: [currentValidator, validator] }
      : validator;

    await db.command({
      collMod: collectionName,
      validator: combinedValidator,
      validationLevel: existingCollection?.options?.validationLevel || "strict",
      validationAction: existingCollection?.options?.validationAction || "error",
    });

    const existingIndexes = await payments.listIndexes().toArray();
    const referenceIndexes = existingIndexes.filter(
      (index) => JSON.stringify(index.key) === JSON.stringify({ reference: 1 })
    );
    if (referenceIndexes.length && !referenceIndexes.some((index) => index.unique === true)) {
      throw new Error(
        "A non-unique reference index exists. Resolve it manually; this migration will not drop or replace indexes."
      );
    }
    if (!referenceIndexes.length) {
      await payments.createIndex(
        { reference: 1 },
        { unique: true, name: "uniq_payment_reference" }
      );
    }

    const matchingIndex = existingIndexes.find(
      (index) => index.name === INDEX_NAME
    );
    if (matchingIndex) {
      const expectedKey = { requestId: 1, userId: 1, paymentType: 1 };
      if (
        !matchingIndex.unique ||
        JSON.stringify(matchingIndex.key) !== JSON.stringify(expectedKey) ||
        JSON.stringify(matchingIndex.partialFilterExpression) !==
          JSON.stringify({ requestId: { $type: "string" } })
      ) {
        throw new Error(
          "An index named " + INDEX_NAME + " exists with an unexpected definition. Manual review required."
        );
      }
    } else {
      await payments.createIndex(
        { requestId: 1, userId: 1, paymentType: 1 },
        {
          unique: true,
          partialFilterExpression: { requestId: { $type: "string" } },
          name: INDEX_NAME,
        }
      );
    }

    const verifiedIndexes = await payments.listIndexes().toArray();
    const verified = verifiedIndexes.find((index) => index.name === INDEX_NAME);
    const verifiedReference = verifiedIndexes.some(
      (index) =>
        JSON.stringify(index.key) === JSON.stringify({ reference: 1 }) &&
        index.unique === true
    );
    if (!verified || !verified.unique || !verifiedReference) {
      throw new Error("Payment Stage 1 required index verification failed.");
    }

    const walletsInfo = await db.listCollections({ name: "usercoinwallets" }).next();
    if (!walletsInfo) await db.createCollection("usercoinwallets");
    const wallets = db.collection("usercoinwallets");
    const walletWithoutUser = await wallets.findOne({ $or: [{ userId: { $exists: false } }, { userId: null }] });
    if (walletWithoutUser) {
      throw new Error("Wallet records without userId exist; resolve them manually before migration.");
    }
    const duplicateWalletUsers = await wallets.aggregate([
      { $match: { userId: { $exists: true, $ne: null } } },
      { $group: { _id: "$userId", count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 10 },
    ]).toArray();
    if (duplicateWalletUsers.length) {
      throw new Error("Duplicate wallet userId values exist; resolve manually before migration.");
    }
    const walletIndexes = await wallets.listIndexes().toArray();
    const walletIndex = walletIndexes.find((index) => JSON.stringify(index.key) === JSON.stringify({ userId: 1 }));
    if (walletIndex && !walletIndex.unique) {
      throw new Error("A non-unique wallet userId index exists; resolve it manually before migration.");
    }
    if (!walletIndex) {
      await wallets.createIndex({ userId: 1 }, { unique: true, name: "uniq_wallet_user" });
    }

    const subscriptionsInfo = await db.listCollections({ name: "usersubscriptions" }).next();
    if (!subscriptionsInfo) await db.createCollection("usersubscriptions");
    const subscriptions = db.collection("usersubscriptions");
    const duplicateSubscriptionPayments = await subscriptions.aggregate([
      { $match: { paymentId: { $exists: true, $ne: null } } },
      { $group: { _id: "$paymentId", count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 10 },
    ]).toArray();
    if (duplicateSubscriptionPayments.length) {
      throw new Error("Duplicate subscription paymentId values exist; resolve manually before migration.");
    }
    const subscriptionIndexes = await subscriptions.listIndexes().toArray();
    const subscriptionIndex = subscriptionIndexes.find((index) => index.name === "uniq_subscription_payment");
    const expectedSubscriptionKey = { paymentId: 1 };
    const expectedSubscriptionPartial = { paymentId: { $type: "objectId" } };
    const legacySubscriptionIndex = subscriptionIndex &&
      subscriptionIndex.unique === true &&
      subscriptionIndex.sparse === true &&
      JSON.stringify(subscriptionIndex.key) === JSON.stringify(expectedSubscriptionKey) &&
      !subscriptionIndex.partialFilterExpression;
    const fulfillmentSubscriptionIndex = subscriptionIndex &&
      subscriptionIndex.unique === true &&
      !subscriptionIndex.sparse &&
      JSON.stringify(subscriptionIndex.key) === JSON.stringify(expectedSubscriptionKey) &&
      JSON.stringify(subscriptionIndex.partialFilterExpression) === JSON.stringify(expectedSubscriptionPartial);
    if (subscriptionIndex && !legacySubscriptionIndex && !fulfillmentSubscriptionIndex) {
      throw new Error("uniq_subscription_payment exists with an unexpected definition.");
    }
    if (!subscriptionIndex) {
      await subscriptions.createIndex({ paymentId: 1 }, { unique: true, sparse: true, name: "uniq_subscription_payment" });
    }

    const effectsInfo = await db.listCollections({ name: "paymenteffects" }).next();
    if (!effectsInfo) await db.createCollection("paymenteffects");
    const effects = db.collection("paymenteffects");
    const duplicateEffects = await effects.aggregate([
      { $group: { _id: { paymentId: "$paymentId", effectType: "$effectType" }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 10 },
    ]).toArray();
    if (duplicateEffects.length) {
      throw new Error("Duplicate payment effect records exist; resolve manually before migration.");
    }
    const effectIndexes = await effects.listIndexes().toArray();
    const effectIndex = effectIndexes.find((index) => index.name === "uniq_payment_effect");
    if (effectIndex && (!effectIndex.unique || JSON.stringify(effectIndex.key) !== JSON.stringify({ paymentId: 1, effectType: 1 }))) {
      throw new Error("uniq_payment_effect exists with an unexpected definition.");
    }
    if (!effectIndex) {
      await effects.createIndex({ paymentId: 1, effectType: 1 }, { unique: true, name: "uniq_payment_effect" });
    }

    console.log("Payment initialization and fulfillment idempotency migration completed.");
    console.log("Payment validator installed and request id index verified.");
    console.log("Keep Payment writers quiesced until the deployment operator verifies this database and explicitly authorizes writer resumption.");
  } finally {
    await mongoose.disconnect();
  }
}

migrate().catch(async (error) => {
  console.error("Payment Stage 1 migration failed:", error.message);
  try {
    await mongoose.disconnect();
  } catch (_disconnectError) {
    // Preserve the migration error.
  }
  process.exitCode = 1;
});
