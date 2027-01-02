const mongoose = require("mongoose");

/**
 * Persist the verified provider event as a durable fulfillment work item before
 * applying any user-facing financial effect. The unique paymentId index makes
 * repeated webhook/verification delivery converge on one operation.
 */
function createPaymentFulfillmentQueue({ PaymentFulfillment, clock = () => new Date() }) {
  if (!PaymentFulfillment) throw new Error("PaymentFulfillment model is required.");

  return async function enqueueVerifiedPayment(payment) {
    if (!payment?._id || !payment.reference || !payment.userId) {
      throw new Error("Persisted payment identity is required before fulfillment can be queued.");
    }
    if (!["coins", "subscription"].includes(payment.paymentType)) {
      throw new Error("Unsupported payment type cannot be queued for fulfillment.");
    }
    if (payment.status === "failed") {
      throw new Error("A payment recorded as failed cannot enter fulfillment; manual investigation is required.");
    }

    const snapshot = {
      paymentId: payment._id,
      paymentType: payment.paymentType,
      amount: payment.amount,
      currency: payment.currency || "NGN",
      coinsPurchased: payment.paymentType === "coins" ? Number(payment.coinsPurchased || 0) : 0,
      planId: payment.paymentType === "subscription" ? payment.subscriptionId || null : null,
      reference: payment.reference,
    };

    const existing = await PaymentFulfillment.findOne({ paymentId: payment._id });
    if (existing) {
      const sameOperation =
        String(existing.paymentId) === String(snapshot.paymentId) &&
        existing.paymentType === snapshot.paymentType &&
        existing.amount === snapshot.amount &&
        existing.currency === snapshot.currency &&
        existing.coinsPurchased === snapshot.coinsPurchased &&
        String(existing.planId || "") === String(snapshot.planId || "") &&
        existing.reference === snapshot.reference;
      if (!sameOperation) {
        throw new Error("Existing fulfillment operation does not match the verified payment snapshot; manual investigation is required.");
      }
      return existing;
    }

    try {
      return await PaymentFulfillment.create({
        ...snapshot,
        operationId: new mongoose.Types.ObjectId(),
        status: "pending",
        lastOutcome: "provider_verified",
        manualReview: false,
        createdAt: clock(),
      });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const raced = await PaymentFulfillment.findOne({ paymentId: payment._id });
      if (!raced) throw error;
      const sameOperation =
        raced.paymentType === snapshot.paymentType &&
        raced.amount === snapshot.amount &&
        raced.currency === snapshot.currency &&
        raced.coinsPurchased === snapshot.coinsPurchased &&
        String(raced.planId || "") === String(snapshot.planId || "") &&
        raced.reference === snapshot.reference;
      if (!sameOperation) {
        throw new Error("Concurrent fulfillment operation conflicts with verified payment snapshot; manual investigation is required.");
      }
      return raced;
    }
  };
}

module.exports = createPaymentFulfillmentQueue;
