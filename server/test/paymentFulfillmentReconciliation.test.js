const test = require("node:test");
const assert = require("node:assert/strict");
const { classifyPaymentFulfillmentEvidence } = require("../src/services/paymentFulfillmentReconciliationService");

test("coin reconciliation reports all_satisfied only with ledger, operation marker and successful payment", () => {
  const result = classifyPaymentFulfillmentEvidence({
    payment: { userId: "user-1", status: "success" },
    workItem: { paymentType: "coins", operationId: "op-1", status: "completed" },
    ledger: { effectType: "coin_credit" },
    walletMarker: { _id: "wallet-1" },
  });
  assert.equal(result.rollup, "all_satisfied");
});

test("unapplied pending payment with no effect evidence is all_missing", () => {
  const result = classifyPaymentFulfillmentEvidence({
    payment: { userId: "user-1", status: "pending" },
    workItem: { paymentType: "coins", operationId: "op-2", status: "pending" },
    ledger: null,
    walletMarker: null,
  });
  assert.equal(result.rollup, "all_missing");
});

test("mixed local evidence is partially_applied and never triggers a financial mutation", () => {
  const result = classifyPaymentFulfillmentEvidence({
    payment: { userId: "user-1", status: "pending" },
    workItem: { paymentType: "coins", operationId: "op-3", status: "in_progress" },
    ledger: { effectType: "coin_credit" },
    walletMarker: null,
  });
  assert.equal(result.rollup, "partially_applied");
  assert.equal(result.outcomes.financialEffect.state, "missing");
});

test("subscription evidence with a mismatched user or plan is uncertain", () => {
  const result = classifyPaymentFulfillmentEvidence({
    payment: { userId: "user-1", status: "success" },
    workItem: { paymentType: "subscription", planId: "plan-1", operationId: "op-4", status: "completed" },
    ledger: { effectType: "subscription_activation" },
    subscription: { userId: "user-2", planId: "plan-1" },
  });
  assert.equal(result.rollup, "uncertain");
});

test("unexpected effect type or completed-state evidence gap is uncertain", () => {
  const result = classifyPaymentFulfillmentEvidence({
    payment: { userId: "user-1", status: "success" },
    workItem: { paymentType: "coins", operationId: "op-5", status: "completed" },
    ledger: { effectType: "subscription_activation" },
    walletMarker: { _id: "wallet-1" },
  });
  assert.equal(result.rollup, "uncertain");
});
