function createPaymentFulfillmentWorker({ Payment, PaymentEffect, PaymentFulfillment, fulfillPayment, workerId, leaseMs = 600000, clock = () => new Date() }) {
  if (!Payment || !PaymentEffect || !PaymentFulfillment || typeof fulfillPayment !== "function") {
    throw new Error("Payment, PaymentFulfillment and fulfillPayment dependencies are required.");
  }
  if (!workerId || typeof workerId !== "string") throw new Error("A stable workerId is required.");
  if (leaseMs !== 600000) throw new Error("The approved recovery interval is fixed at 10 minutes.");

  async function claim(filter) {
    const now = clock();
    return PaymentFulfillment.findOneAndUpdate(
      {
        ...filter,
        manualReview: { $ne: true },
        attemptCount: { $lt: 3 },
        $or: [
          { status: "pending" },
          { status: "failed", nextAttemptAt: { $lte: now } },
          { status: "in_progress", leaseExpiresAt: { $lte: now } },
        ],
      },
      {
        $set: {
          status: "in_progress",
          claimedBy: workerId,
          claimedAt: now,
          leaseExpiresAt: new Date(now.getTime() + leaseMs),
          lastOutcome: "attempt_started",
          nextAttemptAt: null,
        },
        $inc: { claimGeneration: 1, attemptCount: 1 },
        $push: { attemptHistory: { event: "attempt_started", at: now, workerId } },
      },
      { new: true, sort: { createdAt: 1, _id: 1 } }
    );
  }

  async function processClaimed(workItem, fulfillmentOptions = {}) {
    const claimToken = { claimGeneration: workItem.claimGeneration, claimedBy: workerId };
    try {
      const payment = await Payment.findById(workItem.paymentId);
      if (!payment) throw new Error("Payment record is missing for durable fulfillment work item.");
      const result = await fulfillPayment(payment, { ...fulfillmentOptions, fulfillmentClaim: claimToken });
      const current = await PaymentFulfillment.findById(workItem._id).lean();
      if (!current || current.status !== "completed" || current.claimGeneration !== claimToken.claimGeneration) {
        throw new Error("Fulfillment transaction returned without a matching completed claim generation.");
      }
      return { status: "completed", paymentId: workItem.paymentId, result };
    } catch (error) {
      const now = clock();
      const effectType = workItem.paymentType === "coins" ? "coin_credit" : "subscription_activation";
      let effectExists = true;
      let lookupCertain = false;
      try {
        effectExists = Boolean(await PaymentEffect.exists({ paymentId: workItem.paymentId, effectType }));
        lookupCertain = true;
      } catch (_error) {
        lookupCertain = false;
      }
      const safeFailure = lookupCertain && !effectExists;
      const exhausted = workItem.attemptCount >= 3;
      const manualReview = !safeFailure || exhausted;
      const reason = String(error?.message || "Unknown fulfillment worker error").slice(0, 1000);
      const retryAt = manualReview ? null : new Date(now.getTime() + 600000);
      await PaymentFulfillment.updateOne(
        { _id: workItem._id, status: "in_progress", claimGeneration: claimToken.claimGeneration, claimedBy: workerId },
        {
          $set: {
            status: manualReview ? "manual_review" : "failed",
            manualReview,
            lastOutcome: safeFailure ? (exhausted ? "safe_failure_attempt_limit_reached" : "safe_failure_retry_scheduled") : "uncertain_outcome_manual_review",
            failureReason: reason,
            leaseExpiresAt: null,
            nextAttemptAt: retryAt,
          },
          $push: { attemptHistory: { event: manualReview ? "manual_review_required" : "safe_failure_retry_scheduled", at: now, workerId, reason, retryAt } },
        }
      );
      const latest = await PaymentFulfillment.findById(workItem._id).lean();
      if (latest?.status === "completed") return { status: "completed", paymentId: workItem.paymentId, recoveredAfterCommit: true };
      return { status: latest?.status || "manual_review", paymentId: workItem.paymentId, error: reason, retryAt: latest?.nextAttemptAt || null };
    }
  }

  async function markExhaustedClaims(filter = {}) {
    const now = clock();
    await PaymentFulfillment.updateMany(
      {
        ...filter,
        status: { $in: ["pending", "failed", "in_progress"] },
        manualReview: { $ne: true },
        attemptCount: { $gte: 3 },
        $or: [
          { status: "pending" },
          { status: "failed", nextAttemptAt: { $lte: now } },
          { status: "in_progress", leaseExpiresAt: { $lte: now } },
        ],
      },
      { $set: { status: "manual_review", manualReview: true, lastOutcome: "safe_failure_attempt_limit_reached", leaseExpiresAt: null, nextAttemptAt: null } }
    );
  }
  async function processPayment(paymentId, fulfillmentOptions = {}) {
    if (!paymentId) throw new Error("paymentId is required.");
    const current = await PaymentFulfillment.findOne({ paymentId }).lean();
    if (!current) throw new Error("Durable PaymentFulfillment work item does not exist.");
    if (current.status === "completed") return { status: "completed", paymentId };
    if (current.status === "manual_review" || current.manualReview) return { status: "manual_review", paymentId };
    await markExhaustedClaims({ _id: current._id });
    const refreshed = await PaymentFulfillment.findById(current._id).lean();
    if (refreshed?.status === "manual_review") return { status: "manual_review", paymentId };
    const workItem = await claim({ _id: current._id });
    if (!workItem) {
      const latest = await PaymentFulfillment.findById(current._id).lean();
      return { status: latest?.status || "busy", paymentId };
    }
    return processClaimed(workItem, fulfillmentOptions);
  }

  async function processNext() {
    await markExhaustedClaims();
    const workItem = await claim({});
    if (!workItem) return null;
    return processClaimed(workItem);
  }

  return { processPayment, processNext };
}

module.exports = createPaymentFulfillmentWorker;
