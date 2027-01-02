const mongoose = require("mongoose");

const PAYMENT_REQUEST_INDEX = "uniq_payment_request_user_type";

function findPaymentJsonSchema(node) {
  if (!node || typeof node !== "object") return null;
  const schema = node.$jsonSchema;
  const requestIdRule = schema?.properties?.requestId;
  const initializationRule = schema?.properties?.initializationStatus;
  if (
    requestIdRule?.bsonType === "string" &&
    requestIdRule.minLength === 8 &&
    requestIdRule.maxLength === 128 &&
    Array.isArray(initializationRule?.enum) &&
    initializationRule.enum.includes("attempting") &&
    initializationRule.enum.includes("uncertain")
  ) {
    return schema;
  }
  for (const value of Object.values(node)) {
    const found = findPaymentJsonSchema(value);
    if (found) return found;
  }
  return null;
}

async function verifyPaymentStage1DatabaseContract() {
  const db = mongoose.connection.db;
  const collectionInfo = await db
    .listCollections({ name: "payments" }, { nameOnly: false })
    .next();

  if (!collectionInfo) {
    throw new Error(
      "Payment Stage 1 database contract missing: payments collection does not exist. Run the controlled migration before starting the API."
    );
  }

  const payments = db.collection("payments");
  const indexes = await payments.listIndexes().toArray();
  const requestIndex = indexes.find(
    (index) => index.name === PAYMENT_REQUEST_INDEX
  );
  const referenceIndex = indexes.find(
    (index) =>
      JSON.stringify(index.key) === JSON.stringify({ reference: 1 }) &&
      index.unique === true
  );
  const expectedKey = { requestId: 1, userId: 1, paymentType: 1 };
  const expectedPartial = { requestId: { $type: "string" } };

  if (
    !requestIndex ||
    !referenceIndex ||
    requestIndex.unique !== true ||
    JSON.stringify(requestIndex.key) !== JSON.stringify(expectedKey) ||
    JSON.stringify(requestIndex.partialFilterExpression) !== JSON.stringify(expectedPartial)
  ) {
    throw new Error(
      "Payment Stage 1 database contract missing or invalid: required unique request id index is not verified. API startup is blocked."
    );
  }

  const subscriptions = await db.collection("usersubscriptions").listIndexes().toArray();
  const effects = await db.collection("paymenteffects").listIndexes().toArray();
  const wallets = await db.collection("usercoinwallets").listIndexes().toArray();
  const subscriptionIndex = subscriptions.find((i) => i.name === "uniq_subscription_payment");
  const legacySubscriptionIndex = subscriptionIndex &&
    subscriptionIndex.unique === true &&
    subscriptionIndex.sparse === true &&
    JSON.stringify(subscriptionIndex.key) === JSON.stringify({ paymentId: 1 }) &&
    !subscriptionIndex.partialFilterExpression;
  const fulfillmentSubscriptionIndex = subscriptionIndex &&
    subscriptionIndex.unique === true &&
    !subscriptionIndex.sparse &&
    JSON.stringify(subscriptionIndex.key) === JSON.stringify({ paymentId: 1 }) &&
    JSON.stringify(subscriptionIndex.partialFilterExpression) === JSON.stringify({ paymentId: { $type: "objectId" } });
  if (!legacySubscriptionIndex && !fulfillmentSubscriptionIndex) {
    throw new Error("Payment fulfillment contract missing: subscription payment uniqueness index.");
  }
  if (!effects.some((i) => i.name === "uniq_payment_effect" && i.unique === true && JSON.stringify(i.key) === JSON.stringify({ paymentId: 1, effectType: 1 }))) throw new Error("Payment fulfillment contract missing: payment effect uniqueness index.");
  if (!wallets.some((i) => i.unique === true && JSON.stringify(i.key) === JSON.stringify({ userId: 1 }))) throw new Error("Payment fulfillment contract missing: wallet user uniqueness index.");

  const intentInfo = await db.listCollections({ name: "purchaseintents" }, { nameOnly: false }).next();
  if (!intentInfo) {
    throw new Error("PurchaseIntent database contract missing: run the controlled PurchaseIntent migration before starting the API.");
  }
  const intentIndexes = await db.collection("purchaseintents").listIndexes().toArray();
  const requestIntentIndex = intentIndexes.find((index) => index.name === "uniq_purchase_intent_request");
  const paymentIntentIndex = intentIndexes.find((index) => index.name === "uniq_purchase_intent_payment");
  if (
    !requestIntentIndex || requestIntentIndex.unique !== true ||
    JSON.stringify(requestIntentIndex.key) !== JSON.stringify({ userId: 1, paymentType: 1, requestId: 1 }) ||
    !paymentIntentIndex || paymentIntentIndex.unique !== true ||
    JSON.stringify(paymentIntentIndex.key) !== JSON.stringify({ paymentId: 1 })
  ) {
    throw new Error("PurchaseIntent database contract missing or invalid: required unique indexes are not verified.");
  }

  const paymentLinkIndex = (await db.collection("payments").listIndexes().toArray()).find((index) =>
    index.name === "uniq_payment_purchase_intent" &&
    index.unique === true &&
    index.sparse === true &&
    JSON.stringify(index.key) === JSON.stringify({ purchaseIntentId: 1 })
  );
  const intentValidator = intentInfo.options?.validator;
  const hasIntentSchema = (node) => {
    if (!node || typeof node !== "object") return false;
    const schema = node.$jsonSchema;
    if (
      Array.isArray(schema?.required) &&
      ["userId", "requestId", "paymentId", "paymentType", "amount", "currency", "reference", "purchaseSnapshot", "status"].every((field) => schema.required.includes(field)) &&
      schema.properties?.userId?.bsonType === "objectId" &&
      schema.properties?.paymentId?.bsonType === "objectId"
    ) return true;
    return Object.values(node).some(hasIntentSchema);
  };
  if (!paymentLinkIndex || !hasIntentSchema(intentValidator)) {
    throw new Error("PurchaseIntent database contract missing or invalid: payment linkage or collection validator is not verified.");
  }

  const paymentSchema = findPaymentJsonSchema(
    collectionInfo.options?.validator
  );
  const requestIdRule = paymentSchema?.properties?.requestId;
  const initializationRule = paymentSchema?.properties?.initializationStatus;
  const requiredStatuses = [
    "not_started",
    "attempting",
    "initialized",
    "uncertain",
    "rejected",
  ];

  if (
    requestIdRule?.bsonType !== "string" ||
    requestIdRule.minLength !== 8 ||
    requestIdRule.maxLength !== 128 ||
    !Array.isArray(initializationRule?.enum) ||
    !requiredStatuses.every((status) => initializationRule.enum.includes(status))
  ) {
    throw new Error(
      "Payment Stage 1 database contract missing or invalid: Payment collection validator is not verified. API startup is blocked."
    );
  }
  const fulfillmentInfo = await db.listCollections({ name: "paymentfulfillments" }, { nameOnly: false }).next();
  if (!fulfillmentInfo) throw new Error("PaymentFulfillment database contract missing: run the controlled fulfillment migration before starting the API.");
  const fulfillmentIndexes = await db.collection("paymentfulfillments").listIndexes().toArray();
  const requiredFulfillmentIndexes = [
    ["uniq_payment_fulfillment_payment", { paymentId: 1 }, true],
    ["uniq_payment_fulfillment_operation", { operationId: 1 }, true],
    ["idx_payment_fulfillment_status_lease", { status: 1, leaseExpiresAt: 1 }, false],
    ["idx_payment_fulfillment_status_retry", { status: 1, nextAttemptAt: 1 }, false],
    ["idx_payment_fulfillment_status_reconcile", { status: 1, reconciledAt: 1, createdAt: 1 }, false],
  ];
  for (const [name, key, unique] of requiredFulfillmentIndexes) {
    if (!fulfillmentIndexes.some((index) => index.name === name && Boolean(index.unique) === unique && JSON.stringify(index.key) === JSON.stringify(key))) {
      throw new Error(`PaymentFulfillment database contract missing or invalid: ${name}. API startup is blocked.`);
    }
  }
  const workerState = await db.collection("paymentfulfillmentworkerstates").findOne({ _id: "global" });
  if (!Array.isArray(workerState?.activeRetryClaims) || !Array.isArray(workerState?.retryAttemptTimestamps)) {
    throw new Error("PaymentFulfillment global retry limiter state missing. Run the controlled fulfillment migration before starting the API.");
  }
}

const connectDB = async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    await verifyPaymentStage1DatabaseContract();
    console.log("MongoDB Connected; Payment Stage 1 database contract verified");
  } catch (error) {
    console.error("Database startup verification failed:", error);
    process.exit(1);
  }
};

module.exports = connectDB;
