const mongoose = require("mongoose");

function createPaymentInitializationService({ Payment, PurchaseIntent, initializePayment }) {
  if (!Payment || typeof initializePayment !== "function") {
    throw new TypeError("Payment model and initializePayment function are required.");
  }

  return async function createAndInitializePayment({
    userId, email, amount, paymentType, subscriptionId,
    coinsPurchased, metadata = {}, requestId,
  }) {
    if (typeof requestId !== "string" || requestId.trim().length < 8 || requestId.trim().length > 128) {
      const error = new Error("A valid requestId (8-128 characters) is required");
      error.status = 400;
      throw error;
    }

    const normalizedRequestId = requestId.trim();
    const lookup = { requestId: normalizedRequestId, userId, paymentType };
    const sameDetails = (record) =>
      record.amount === amount &&
      String(record.subscriptionId || "") === String(subscriptionId || "") &&
      record.coinsPurchased === (coinsPurchased || 0);

    const existing = await Payment.findOne(lookup);
    if (existing) {
      if (!sameDetails(existing)) {
        const error = new Error("This requestId was already used with different payment details");
        error.status = 409;
        throw error;
      }
      if (existing.status === "pending" && existing.initializationStatus === "initialized" && existing.authorizationUrl) {
        return { ...existing.toObject(), reused: true };
      }
      const error = new Error("Payment initialization requires verification or manual recovery");
      error.status = 409;
      error.reference = existing.reference;
      error.recoveryRequired = true;
      throw error;
    }

    let purchaseIntent = null;
    let paymentId = new mongoose.Types.ObjectId();
    let reference = `uto_${paymentType}_${paymentId.toString()}`;

    if (PurchaseIntent) {
      const intentLookup = { userId, paymentType, requestId: normalizedRequestId };
      purchaseIntent = await PurchaseIntent.findOne(intentLookup);
      if (purchaseIntent) {
        if (!sameDetails(purchaseIntent)) {
          const error = new Error("This requestId was already used with different purchase details");
          error.status = 409;
          throw error;
        }
        paymentId = purchaseIntent.paymentId;
        reference = purchaseIntent.reference;
        if (purchaseIntent.status !== "prepared") {
          const recovery = new Error("Purchase intent already crossed the safe initialization boundary; verify the existing reference or use controlled recovery.");
          recovery.status = 409;
          recovery.reference = reference;
          recovery.recoveryRequired = true;
          throw recovery;
        }
      } else {
        const purchaseSnapshot = {
          productType: paymentType,
          amount,
          currency: "NGN",
          ...(paymentType === "subscription" ? { subscriptionId: String(subscriptionId) } : {}),
          ...(paymentType === "coins" ? { coinsPurchased: coinsPurchased || 0 } : {}),
          metadata,
        };
        try {
          purchaseIntent = await PurchaseIntent.create({
            userId,
            requestId: normalizedRequestId,
            paymentId,
            paymentType,
            amount,
            currency: "NGN",
            subscriptionId,
            coinsPurchased: coinsPurchased || 0,
            reference,
            purchaseSnapshot,
            status: "prepared",
            statusUpdatedAt: new Date(),
          });
        } catch (error) {
          if (!error || error.code !== 11000) throw error;
          purchaseIntent = await PurchaseIntent.findOne(intentLookup);
          if (!purchaseIntent) throw error;
          if (!sameDetails(purchaseIntent)) {
            const conflict = new Error("This requestId was already used with different purchase details");
            conflict.status = 409;
            throw conflict;
          }
          if (purchaseIntent.status !== "prepared") {
            const recovery = new Error("Purchase intent already crossed the safe initialization boundary; verify the existing reference or use controlled recovery.");
            recovery.status = 409;
            recovery.reference = purchaseIntent.reference;
            recovery.recoveryRequired = true;
            throw recovery;
          }
          paymentId = purchaseIntent.paymentId;
          reference = purchaseIntent.reference;
        }
      }
    }

    let payment;
    try {
      payment = await Payment.create({
        _id: paymentId,
        userId,
        subscriptionId,
        amount,
        reference,
        requestId: normalizedRequestId,
        ...(purchaseIntent ? { purchaseIntentId: purchaseIntent._id } : {}),
        paymentType,
        coinsPurchased: coinsPurchased || 0,
        metadata,
        initializationStatus: "attempting",
        initializationAttemptedAt: new Date(),
      });
    } catch (error) {
      if (error && error.code === 11000) {
        const raced = await Payment.findOne(lookup);
        if (raced) {
          if (!sameDetails(raced)) {
            const conflict = new Error("This requestId was already used with different payment details");
            conflict.status = 409;
            throw conflict;
          }
          if (raced.status === "pending" && raced.initializationStatus === "initialized" && raced.authorizationUrl) {
            return { ...raced.toObject(), reused: true };
          }
          const recovery = new Error("Payment initialization requires verification or manual recovery");
          recovery.status = 409;
          recovery.reference = raced.reference;
          recovery.recoveryRequired = true;
          throw recovery;
        }
      }
      throw error;
    }

    if (purchaseIntent) {
      await PurchaseIntent.updateOne(
        { _id: purchaseIntent._id, status: "prepared" },
        { $set: { status: "initialization_attempting", statusUpdatedAt: new Date() } }
      );
    }

    try {
      const result = await initializePayment(
        email,
        amount,
        { ...metadata, paymentType, userId: String(userId) },
        reference
      );
      if (!result || result.reference !== reference || !result.authorization_url || !result.access_code) {
        throw new Error("Paystack returned an incomplete or mismatched initialization response");
      }

      payment.initializationStatus = "initialized";
      payment.initializedAt = new Date();
      payment.authorizationUrl = result.authorization_url;
      payment.accessCode = result.access_code;
      await payment.save();
      if (purchaseIntent) {
        await PurchaseIntent.updateOne(
          { _id: purchaseIntent._id },
          { $set: { status: "initialized", statusUpdatedAt: new Date() } }
        );
      }

      return {
        ...payment.toObject(),
        authorization_url: result.authorization_url,
        access_code: result.access_code,
        reused: false,
      };
    } catch (error) {
      payment.initializationStatus = "uncertain";
      payment.initializationError = String(error.message || "Unknown initialization error").slice(0, 500);
      try {
        await payment.save();
        if (purchaseIntent) {
          await PurchaseIntent.updateOne(
            { _id: purchaseIntent._id },
            { $set: { status: "uncertain", statusUpdatedAt: new Date() } }
          );
        }
      } catch (_persistenceError) {
        const recovery = new Error("Payment initialization may have reached Paystack and its recovery state could not be persisted. Do not initialize again; reconcile the existing reference.");
        recovery.status = 503;
        recovery.reference = reference;
        recovery.recoveryRequired = true;
        throw recovery;
      }

      const recovery = new Error("Payment initialization outcome is uncertain; verify the existing reference before taking further action");
      recovery.status = 502;
      recovery.reference = reference;
      recovery.recoveryRequired = true;
      throw recovery;
    }
  };
}

module.exports = createPaymentInitializationService;
