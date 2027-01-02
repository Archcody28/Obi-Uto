const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const PaymentFulfillment = require("../src/models/PaymentFulfillment");
const UserCoinWallet = require("../src/models/UserCoinWallet");

test("PaymentFulfillment schema compiles with the required identity and snapshot fields", () => {
  for (const field of ["paymentId", "operationId", "paymentType", "amount", "currency", "coinsPurchased", "planId", "reference"]) {
    assert.ok(PaymentFulfillment.schema.path(field), `missing schema path: ${field}`);
  }
  assert.equal(PaymentFulfillment.schema.path("paymentId").options.ref, "Payment");
  assert.equal(PaymentFulfillment.schema.path("paymentId").options.required, true);
  assert.equal(PaymentFulfillment.schema.path("paymentId").options.immutable, true);
  assert.equal(PaymentFulfillment.schema.path("operationId").options.required, true);
  assert.equal(PaymentFulfillment.schema.path("operationId").options.immutable, true);
  assert.equal(PaymentFulfillment.schema.path("currency").defaultValue, "NGN");
  assert.equal(PaymentFulfillment.schema.path("attemptCount").defaultValue, 0);
  assert.ok(PaymentFulfillment.schema.path("attemptHistory"));
  assert.ok(PaymentFulfillment.schema.path("nextAttemptAt"));
});

test("PaymentFulfillment requires scalar paymentId and operationId ObjectIds", () => {
  const missing = new PaymentFulfillment({ paymentType: "coins", amount: 100, reference: "ref-1" });
  const missingErrors = missing.validateSync().errors;
  assert.ok(missingErrors.paymentId);
  assert.ok(missingErrors.operationId);

  const id = new mongoose.Types.ObjectId();
  const invalidPaymentId = new PaymentFulfillment({
    paymentId: [id],
    operationId: new mongoose.Types.ObjectId(),
    paymentType: "coins",
    amount: 100,
    reference: "ref-2",
  });
  assert.ok(invalidPaymentId.validateSync().errors.paymentId);

  const invalidOperationId = new PaymentFulfillment({
    paymentId: id,
    operationId: [new mongoose.Types.ObjectId()],
    paymentType: "coins",
    amount: 100,
    reference: "ref-2",
  });
  assert.ok(invalidOperationId.validateSync().errors.operationId);
});

test("PaymentFulfillment enforces payment type and excludes rejected lifecycle state", () => {
  const base = {
    paymentId: new mongoose.Types.ObjectId(),
    operationId: new mongoose.Types.ObjectId(),
    amount: 100,
    reference: "ref-3",
  };
  assert.equal(new PaymentFulfillment({ ...base, paymentType: "coins" }).validateSync(), undefined);
  assert.ok(new PaymentFulfillment({ ...base, paymentType: "other" }).validateSync().errors.paymentType);
  assert.ok(new PaymentFulfillment({ ...base, paymentType: "coins", status: "rejected" }).validateSync().errors.status);
});

test("PaymentFulfillment declares full unique paymentId and operationId indexes", () => {
  const indexes = PaymentFulfillment.schema.indexes();
  const paymentIndex = indexes.find(([keys]) => keys.paymentId === 1);
  const operationIndex = indexes.find(([keys]) => keys.operationId === 1);
  assert.ok(paymentIndex);
  assert.equal(paymentIndex[1].unique, true);
  assert.equal(paymentIndex[1].partialFilterExpression, undefined);
  assert.ok(operationIndex);
  assert.equal(operationIndex[1].unique, true);
});

test("UserCoinWallet exposes stable appliedCreditOperations markers without runtime behavior", () => {
  const path = UserCoinWallet.schema.path("appliedCreditOperations");
  assert.ok(path);
  assert.equal(path.instance, "Array");
  assert.equal(path.caster.instance, "ObjectId");
  const wallet = new UserCoinWallet({ userId: new mongoose.Types.ObjectId() });
  assert.deepEqual(wallet.appliedCreditOperations, []);
});
