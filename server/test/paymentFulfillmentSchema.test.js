const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const PaymentFulfillment = require("../src/models/PaymentFulfillment");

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
});

test("PaymentFulfillment requires scalar paymentId and operationId ObjectIds", () => {
  const missing = new PaymentFulfillment({ paymentType: "coins", amount: 100, reference: "ref-1" });
  assert.ok(missing.validateSync().errors.paymentId);
  assert.ok(missing.validateSync().errors.operationId);

  const id = new mongoose.Types.ObjectId();
  assert.throws(() => new PaymentFulfillment({
    paymentId: [id],
    operationId: new mongoose.Types.ObjectId(),
    paymentType: "coins",
    amount: 100,
    reference: "ref-2",
  }), /Cast to ObjectId failed/);
  assert.throws(() => new PaymentFulfillment({
    paymentId: id,
    operationId: [new mongoose.Types.ObjectId()],
    paymentType: "coins",
    amount: 100,
    reference: "ref-2",
  }), /Cast to ObjectId failed/);
});

test("PaymentFulfillment enforces payment type and excludes rejected lifecycle state", () => {
  const base = {
    paymentId: new mongoose.Types.ObjectId(),
    operationId: new mongoose.Types.ObjectId(),
    amount: 100,
    reference: "ref-3",
  };
  assert.ok(new PaymentFulfillment({ ...base, paymentType: "coins" }).validateSync() == null);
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
