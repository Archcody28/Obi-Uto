function classifyPaymentFulfillmentEvidence({ payment, workItem, ledger, walletMarker, subscription }) {
  const expectedEffectType = workItem.paymentType === "coins" ? "coin_credit" : "subscription_activation";
  let ledgerState = "missing";
  if (ledger) ledgerState = ledger.effectType === expectedEffectType ? "satisfied" : "uncertain";

  let financialEffectState = "missing";
  if (workItem.paymentType === "coins") {
    financialEffectState = walletMarker ? "satisfied" : "missing";
  } else if (subscription) {
    const matches = String(subscription.userId) === String(payment.userId) &&
      String(subscription.planId) === String(workItem.planId);
    financialEffectState = matches ? "satisfied" : "uncertain";
  }

  const paymentState = payment.status === "success" ? "satisfied" : payment.status === "pending" ? "missing" : "uncertain";
  const states = [ledgerState, financialEffectState, paymentState];
  let rollup;
  if (states.includes("uncertain")) rollup = "uncertain";
  else if (states.every((state) => state === "satisfied")) rollup = "all_satisfied";
  else if (states.every((state) => state === "missing")) rollup = "all_missing";
  else rollup = "partially_applied";

  // A completed work item must have all transactional evidence; conversely,
  // fully committed evidence with a non-completed work item is inconsistent.
  if ((workItem.status === "completed" && rollup !== "all_satisfied") ||
      (workItem.status !== "completed" && rollup === "all_satisfied")) {
    rollup = "uncertain";
  }

  return {
    rollup,
    outcomes: {
      effectLedger: { state: ledgerState, expectedEffectType },
      financialEffect: {
        state: financialEffectState,
        kind: workItem.paymentType === "coins" ? "wallet_operation_marker" : "payment_linked_subscription",
        operationId: String(workItem.operationId),
      },
      paymentStatus: { state: paymentState, value: payment.status },
    },
  };
}

function createPaymentFulfillmentReconciliationService({ mongoose, Payment, PaymentEffect, PaymentFulfillment, UserCoinWallet, UserSubscription, clock = () => new Date() }) {
  if (!mongoose || !Payment || !PaymentEffect || !PaymentFulfillment || !UserCoinWallet || !UserSubscription) {
    throw new Error("Reconciliation database dependencies are required.");
  }

  async function reconcilePayment(paymentId, reconciledBy = "system:payment-fulfillment-reconciler") {
    if (!paymentId) throw new Error("paymentId is required.");
    const session = await mongoose.startSession();
    let snapshot;
    try {
      await session.withTransaction(async () => {
        const workItem = await PaymentFulfillment.findOne({ paymentId }).session(session).lean();
        const payment = await Payment.findById(paymentId).session(session).lean();
        if (!workItem || !payment) throw new Error("Payment or PaymentFulfillment record is missing; reconciliation cannot infer missing evidence.");
        const expectedEffectType = workItem.paymentType === "coins" ? "coin_credit" : "subscription_activation";
        const ledger = await PaymentEffect.findOne({ paymentId, effectType: expectedEffectType }).session(session).lean();
        let walletMarker = null;
        let subscription = null;
        if (workItem.paymentType === "coins") {
          walletMarker = await UserCoinWallet.findOne({ userId: payment.userId, appliedCreditOperations: workItem.operationId }).session(session).select("_id").lean();
        } else {
          subscription = await UserSubscription.findOne({ paymentId }).session(session).lean();
        }
        snapshot = { workItem, ...classifyPaymentFulfillmentEvidence({ payment, workItem, ledger, walletMarker, subscription }) };
      }, { readConcern: { level: "snapshot" }, readPreference: "primary" });
    } finally {
      await session.endSession();
    }

    const reconciledAt = clock();
    const update = await PaymentFulfillment.updateOne(
      { _id: snapshot.workItem._id, status: snapshot.workItem.status, claimGeneration: snapshot.workItem.claimGeneration },
      {
        $set: {
          reconciliationOutcomes: snapshot.outcomes,
          reconciliationRollup: snapshot.rollup,
          reconciledAt,
          reconciledBy,
          reconciliationEvidence: { source: "mongo_snapshot", readAt: reconciledAt },
        },
        $push: { reconciliationHistory: { rollup: snapshot.rollup, outcomes: snapshot.outcomes, reconciledAt, reconciledBy } },
      }
    );
    if (update.matchedCount !== 1) return { status: "stale_snapshot", paymentId };
    return { status: "reconciled", paymentId, rollup: snapshot.rollup, outcomes: snapshot.outcomes };
  }

  async function reconcileNext() {
    const candidate = await PaymentFulfillment.findOne({ reconciledAt: null }).sort({ createdAt: 1 }).lean();
    if (!candidate) return null;
    return reconcilePayment(candidate.paymentId);
  }

  return { reconcilePayment, reconcileNext };
}

module.exports = createPaymentFulfillmentReconciliationService;
module.exports.classifyPaymentFulfillmentEvidence = classifyPaymentFulfillmentEvidence;
