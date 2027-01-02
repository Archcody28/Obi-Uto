function createPaymentFulfillmentService({ mongoose, Payment, PaymentEffect, PaymentFulfillment, PurchaseIntent, UserSubscription, SubscriptionPlan, UserCoinWallet, User }) {
  return async function fulfillPayment(payment, options = {}) {
    if (!payment?._id || !payment.userId) throw new Error("Persisted payment identity is required.");
    const effectType = payment.paymentType === "coins" ? "coin_credit" : payment.paymentType === "subscription" ? "subscription_activation" : null;
    if (!effectType) throw new Error("Unsupported payment type; manual recovery is required.");
    const fulfillmentFilter = {
      paymentId: payment._id,
      status: { $in: ["pending", "claimed", "in_progress", "completed"] },
      ...(options.fulfillmentClaim ? {
        status: "in_progress",
        claimGeneration: options.fulfillmentClaim.claimGeneration,
        claimedBy: options.fulfillmentClaim.claimedBy,
      } : {}),
    };
    const session = await mongoose.startSession();
    let result;
    try {
      await session.withTransaction(async () => {
        let durableWorkItem = null;
        if (PaymentFulfillment) {
          durableWorkItem = await PaymentFulfillment.findOne(fulfillmentFilter).session(session);
          if (!durableWorkItem || !durableWorkItem.operationId) {
            throw new Error("Durable PaymentFulfillment claim is missing or stale; financial transaction aborted.");
          }
        }
        if (PurchaseIntent && payment.purchaseIntentId) {
          const intent = await PurchaseIntent.findOne({
            _id: payment.purchaseIntentId,
            paymentId: payment._id,
          }).session(session);
          const sameProduct =
            intent &&
            String(intent.userId) === String(payment.userId) &&
            intent.paymentType === payment.paymentType &&
            intent.amount === payment.amount &&
            intent.currency === "NGN" &&
            intent.reference === payment.reference &&
            (payment.paymentType !== "coins" || intent.coinsPurchased === Number(payment.coinsPurchased || 0)) &&
            (payment.paymentType !== "subscription" || String(intent.subscriptionId || "") === String(payment.subscriptionId || ""));
          if (!sameProduct || intent.status === "manual_review") {
            throw new Error("PurchaseIntent evidence is missing, inconsistent, or held for manual review; financial transaction aborted.");
          }
        }
        const existing = await PaymentEffect.findOne({ paymentId: payment._id, effectType }).session(session);
        if (existing) {
          await Payment.updateOne({ _id: payment._id }, { $set: { status: "success", ...(options.gateway ? { gateway: options.gateway } : {}) } }, { session });
          if (PurchaseIntent && payment.purchaseIntentId) {
            await PurchaseIntent.updateOne(
              { _id: payment.purchaseIntentId },
              { $set: { status: "completed", statusUpdatedAt: new Date() } },
              { session }
            );
          }
          if (PaymentFulfillment) {
            const fulfillmentUpdate = await PaymentFulfillment.updateOne(
              fulfillmentFilter,
              { $set: { status: "completed", completedAt: new Date(), lastOutcome: "effect_already_committed", failureReason: null, leaseExpiresAt: null }, $push: { attemptHistory: { event: "effect_already_committed", at: new Date(), claimGeneration: options.fulfillmentClaim?.claimGeneration || null } } },
              { session }
            );
            if (fulfillmentUpdate.matchedCount !== 1) {
              throw new Error("Durable PaymentFulfillment work item is missing or not eligible; replay transaction aborted.");
            }
          }
          result = { message: payment.paymentType === "coins" ? "Coins already credited" : "Subscription already activated" };
          return;
        }
        if (payment.paymentType === "coins") {
          if (durableWorkItem) {
            const priorMarker = await UserCoinWallet.findOne({
              userId: payment.userId,
              appliedCreditOperations: durableWorkItem.operationId,
            }).session(session).select("_id");
            if (priorMarker) {
              throw new Error("Coin operation marker exists without its PaymentEffect ledger; manual review is required.");
            }
          }
          const quantity = Number(payment.coinsPurchased || 0);
          if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error("Invalid coin quantity; manual recovery is required.");
          const wallet = await UserCoinWallet.findOneAndUpdate(
            { userId: payment.userId },
            {
              $inc: { coins: quantity, totalPurchased: quantity },
              ...(durableWorkItem ? { $push: { appliedCreditOperations: { $each: [durableWorkItem.operationId], $slice: -256 } } } : {}),
            },
            { new: true, upsert: true, session }
          );
          result = { message: "Coins credited", wallet };
        } else {
          const plan = await SubscriptionPlan.findById(payment.subscriptionId).session(session);
          if (!plan) throw new Error("Paid subscription plan is missing; manual recovery is required.");
          const startDate = new Date();
          await UserSubscription.create([{
            userId: payment.userId, paymentId: payment._id, planId: payment.subscriptionId,
            startDate, endDate: new Date(startDate.getTime() + Number(plan.durationDays || 30) * 86400000), status: "active",
          }], { session });
          await User.updateOne({ _id: payment.userId }, { $set: { subscription: "premium" } }, { session });
          result = { message: "Payment verified - premium activated" };
        }
        await PaymentEffect.create([{ paymentId: payment._id, effectType, completedAt: new Date() }], { session });
        await Payment.updateOne({ _id: payment._id }, { $set: { status: "success", ...(options.gateway ? { gateway: options.gateway } : {}) } }, { session });
        if (PurchaseIntent && payment.purchaseIntentId) {
          await PurchaseIntent.updateOne(
            { _id: payment.purchaseIntentId },
            { $set: { status: "completed", statusUpdatedAt: new Date() } },
            { session }
          );
        }
        if (PaymentFulfillment) {
          const fulfillmentUpdate = await PaymentFulfillment.updateOne(
            fulfillmentFilter,
            { $set: { status: "completed", completedAt: new Date(), lastOutcome: "effect_committed", failureReason: null, leaseExpiresAt: null }, $push: { attemptHistory: { event: "effect_committed", at: new Date(), claimGeneration: options.fulfillmentClaim?.claimGeneration || null } } },
            { session }
          );
          if (fulfillmentUpdate.matchedCount !== 1) {
            throw new Error("Durable PaymentFulfillment work item is missing or not eligible; financial transaction aborted.");
          }
        }
      });
      return result;
    } finally {
      await session.endSession();
    }
  };
}
module.exports = createPaymentFulfillmentService;
