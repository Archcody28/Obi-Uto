const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const PurchaseIntent = require("../src/models/PurchaseIntent");

test("PurchaseIntent stores immutable server-priced purchase evidence", () => {
  const userId = new mongoose.Types.ObjectId();
  const paymentId = new mongoose.Types.ObjectId();
  const intent = new PurchaseIntent({
    userId,
    requestId: "purchase-request-123",
    paymentId,
    paymentType: "coins",
    amount: 2000,
    coinsPurchased: 250,
    reference: "uto_coins_" + paymentId,
    purchaseSnapshot: { productType: "coins", amount: 2000, currency: "NGN", coinsPurchased: 250 },
  });
  assert.equal(intent.validateSync(), undefined);
  for (const field of ["userId", "requestId", "paymentId", "paymentType", "amount", "currency", "coinsPurchased", "reference", "purchaseSnapshot"]) {
    assert.equal(PurchaseIntent.schema.path(field).options.immutable, true, field);
  }
  assert.equal(intent.currency, "NGN");
});

test("PurchaseIntent rejects unsupported products and malformed request identity", () => {
  const intent = new PurchaseIntent({
    userId: new mongoose.Types.ObjectId(),
    requestId: "short",
    paymentId: new mongoose.Types.ObjectId(),
    paymentType: "other",
    amount: 10,
    reference: "ref",
    purchaseSnapshot: {},
  });
  const errors = intent.validateSync().errors;
  assert.ok(errors.requestId);
  assert.ok(errors.paymentType);
});

test("PurchaseIntent enforces unique request and payment identities", () => {
  const indexes = PurchaseIntent.schema.indexes();
  assert.ok(indexes.some(([key, options]) =>
    key.userId === 1 && key.paymentType === 1 && key.requestId === 1 && options.unique
  ));
  assert.ok(indexes.some(([key, options]) => key.paymentId === 1 && options.unique));
});
