const crypto = require("crypto");
function createPaymentFulfillmentWorker({ Payment, PaymentEffect, PaymentFulfillment, WorkerState, UserCoinWallet, UserSubscription, fulfillPayment, workerId, leaseMs = 600000, clock = () => new Date() }) {
  if (!Payment || !PaymentEffect || !PaymentFulfillment || !WorkerState || !UserCoinWallet || !UserSubscription || typeof fulfillPayment !== "function") {
    throw new Error("Payment, PaymentFulfillment and fulfillPayment dependencies are required.");
  }
  if (!workerId || typeof workerId !== "string") throw new Error("A stable workerId is required.");
  if (leaseMs !== 600000) throw new Error("The approved recovery interval is fixed at 10 minutes.");

  async function acquireRetrySlot() {
    const now = clock();
    const token = crypto.randomUUID();
    const windowStart = new Date(now.getTime() - 600000);
    await WorkerState.updateOne({ _id: "global" }, { $pull: { activeRetryClaims: { leaseExpiresAt: { $lte: now } }, retryAttemptTimestamps: { at: { $lte: windowStart } } } });
    const acquired = await WorkerState.findOneAndUpdate(
      { _id: "global", $expr: { $and: [
        { $lt: [{ $size: { $ifNull: ["$activeRetryClaims", []] } }, 5] },
        { $lt: [{ $size: { $ifNull: ["$retryAttemptTimestamps", []] } }, 30] },
      ] } },
      { $push: { activeRetryClaims: { token, leaseExpiresAt: new Date(now.getTime() + leaseMs) }, retryAttemptTimestamps: { token, at: now } } },
      { new: true }
    );
    return acquired ? token : null;
  }

  async function releaseRetrySlot(token) {
    if (token) await WorkerState.updateOne({ _id: "global" }, { $pull: { activeRetryClaims: { token } } });
  }
  async function cancelRetrySlot(token) {
    if (token) await WorkerState.updateOne(
      { _id: "global" },
      { $pull: { activeRetryClaims: { token }, retryAttemptTimestamps: { token } } }
    );
  }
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
          reconciledAt: null,
          reconciliationRollup: null,
          reconciliationOutcomes: {},
        },
        $inc: { claimGeneration: 1, attemptCount: 1 },
        $push: { attemptHistory: { event: "attempt_started", at: now, workerId } },
      },
      { new: true, sort: { createdAt: 1, _id: 1 } }
    );
  }

  async function processClaimed(workItem, fulfillmentOptions = {}, retryToken = null) {
    const claimToken = { claimGeneration: workItem.claimGeneration, claimedBy: workerId };
    const heartbeat = setInterval(async () => {
      const leaseExpiresAt = new Date(clock().getTime() + leaseMs);
      try {
        const lease = await PaymentFulfillment.updateOne(
          { _id: workItem._id, status: "in_progress", claimGeneration: claimToken.claimGeneration, claimedBy: workerId },
          { $set: { leaseExpiresAt } }
        );
        if (retryToken) {
          await WorkerState.updateOne(
            { _id: "global", "activeRetryClaims.token": retryToken },
            { $set: { "activeRetryClaims.$.leaseExpiresAt": leaseExpiresAt } }
          );
        }
        if (lease.matchedCount !== 1) console.error("Payment fulfillment worker lost its fenced lease.");
      } catch (error) {
        console.error("Payment fulfillment lease renewal failed:", error.message);
      }
    }, 30000);
    heartbeat.unref?.();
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
      let ledgerLookupCertain = false;
      let financialEffectExists = true;
      let effectLookupCertain = false;
      try {
        effectExists = Boolean(await PaymentEffect.exists({ paymentId: workItem.paymentId, effectType }));
        ledgerLookupCertain = true;
      } catch (_error) {
        ledgerLookupCertain = false;
      }
      try {
        const paymentEvidence = await Payment.findById(workItem.paymentId);
        if (!paymentEvidence) throw new Error("Payment evidence is missing.");
        if (workItem.paymentType === "coins") {
          financialEffectExists = Boolean(await UserCoinWallet.findOne({
            userId: paymentEvidence.userId,
            appliedCreditOperations: workItem.operationId,
          }));
        } else {
          financialEffectExists = Boolean(await UserSubscription.findOne({ paymentId: workItem.paymentId }));
        }
        effectLookupCertain = true;
      } catch (_error) {
        effectLookupCertain = false;
      }
      const safeFailure = ledgerLookupCertain && effectLookupCertain && !effectExists && !financialEffectExists;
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
            reconciledAt: null,
            reconciliationRollup: null,
            reconciliationOutcomes: {},
          },
          $push: { attemptHistory: { event: manualReview ? "manual_review_required" : "safe_failure_retry_scheduled", at: now, workerId, reason, retryAt } },
        }
      );
      const latest = await PaymentFulfillment.findById(workItem._id).lean();
      if (latest?.status === "completed") return { status: "completed", paymentId: workItem.paymentId, recoveredAfterCommit: true };
      return { status: latest?.status || "manual_review", paymentId: workItem.paymentId, error: reason, retryAt: latest?.nextAttemptAt || null };
    } finally {
      clearInterval(heartbeat);
      try {
        await releaseRetrySlot(retryToken);
      } catch (releaseError) {
        console.error("Payment fulfillment retry slot release failed; its lease will expire:", releaseError.message);
      }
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
      { $set: { status: "manual_review", manualReview: true, lastOutcome: "safe_failure_attempt_limit_reached", leaseExpiresAt: null, nextAttemptAt: null, reconciledAt: null, reconciliationRollup: null, reconciliationOutcomes: {} } }
    );
  }
  async function processPayment(paymentId, fulfillmentOptions = {}) {
    if (!paymentId) throw new Error("paymentId is required.");
    const current = await PaymentFulfillment.findOne({ paymentId }).lean();
    if (!current) throw new Error("Durable PaymentFulfillment work item does not exist.");
    if (current.status === "completed") return { status: "completed", paymentId };
    if (current.status === "manual_review" || current.manualReview) return { status: "manual_review", paymentId };
    if (current.status === "failed" && current.nextAttemptAt && current.nextAttemptAt > clock()) {
      return { status: "retry_scheduled", paymentId, retryAt: current.nextAttemptAt };
    }
    if (current.status === "in_progress" && current.leaseExpiresAt && current.leaseExpiresAt > clock()) {
      return { status: "in_progress", paymentId };
    }
    await markExhaustedClaims({ _id: current._id });
    const refreshed = await PaymentFulfillment.findById(current._id).lean();
    if (refreshed?.status === "manual_review") return { status: "manual_review", paymentId };
    const isRetry = current.attemptCount > 0;
    const retryToken = isRetry ? await acquireRetrySlot() : null;
    if (isRetry && !retryToken) return { status: "retry_deferred_by_global_cap", paymentId };
    const workItem = await claim({ _id: current._id });
    if (!workItem) {
      await cancelRetrySlot(retryToken);
      const latest = await PaymentFulfillment.findById(current._id).lean();
      return { status: latest?.status || "busy", paymentId };
    }
    return processClaimed(workItem, fulfillmentOptions, retryToken);
  }

  async function processNext() {
    const pending = await PaymentFulfillment.findOne({ status: "pending", manualReview: { $ne: true } }).sort({ createdAt: 1 }).lean();
    if (!pending) return null;
    return processPayment(pending.paymentId);
  }

  async function processNextRetry() {
    await markExhaustedClaims();
    const now = clock();
    const due = await PaymentFulfillment.findOne({
      manualReview: { $ne: true },
      attemptCount: { $lt: 3 },
      $or: [
        { status: "failed", nextAttemptAt: { $lte: now } },
        { status: "in_progress", leaseExpiresAt: { $lte: now } },
      ],
    }).sort({ nextAttemptAt: 1, createdAt: 1 }).lean();
    if (!due) return null;
    return processPayment(due.paymentId);
  }

  return { processPayment, processNext, processNextRetry };
}

module.exports = createPaymentFulfillmentWorker;
