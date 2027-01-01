const test = require("node:test");
const assert = require("node:assert/strict");
const createService = require("../src/services/paymentFulfillmentService");

test("coin fulfillment records one durable effect and marks payment successful", async () => {
  let credit = 0, status = "pending", ledger = false;
  const session = { withTransaction: async (fn) => fn(), endSession: async () => {} };
  const service = createService({
    mongoose: { startSession: async () => session },
    Payment: { updateOne: async (_f, u) => { status = u.$set.status; } },
    PaymentEffect: {
      findOne: () => ({ session: async () => ledger ? ({}) : null }),
      create: async ([row]) => { ledger = true; assert.equal(row.effectType, "coin_credit"); },
    },
    UserCoinWallet: { findOneAndUpdate: async (_f, u) => { credit += u.$inc.coins; return { coins: credit }; } },
    UserSubscription: {}, SubscriptionPlan: {}, User: {},
  });
  const payment = { _id: "p1", userId: "u1", paymentType: "coins", coinsPurchased: 100 };
  await service(payment);
  assert.equal(credit, 100);
  assert.equal(status, "success");
  assert.equal(ledger, true);
});
