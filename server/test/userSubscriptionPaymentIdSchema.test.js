const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const UserSubscription = require("../src/models/UserSubscription");

test("UserSubscription paymentId is an optional Payment ObjectId", () => {
  const path = UserSubscription.schema.path("paymentId");
  assert.ok(path);
  assert.equal(path.options.ref, "Payment");
  assert.equal(path.options.required, undefined);
  assert.equal(new UserSubscription({}).validateSync(), undefined);
  assert.equal(new UserSubscription({ paymentId: null }).validateSync(), undefined);
});

test("UserSubscription rejects array-valued paymentId before ObjectId casting", () => {
  const doc = new UserSubscription({ paymentId: [new mongoose.Types.ObjectId()] });
  assert.ok(doc.validateSync().errors.paymentId);
});

test("UserSubscription declares a partial unique paymentId index", () => {
  const index = UserSubscription.schema.indexes().find(([keys]) => keys.paymentId === 1);
  assert.ok(index);
  assert.equal(index[1].unique, true);
  assert.deepEqual(index[1].partialFilterExpression, { paymentId: { $type: "objectId" } });
});
