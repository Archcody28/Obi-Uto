const mongoose = require("mongoose");

function createPaymentInitializationService({ Payment, initializePayment }) {
  if (!Payment || typeof initializePayment !== "function") {
    throw new TypeError("Payment model and initializePayment function are required.");
  }

  return async function createAndInitializePayment({
    userId, email, amount, paymentType, subscriptionId,
    coinsPurchased, metadata = {}, requestId,
  }) {
    if (
      typeof requestId !== "string" ||
      requestId.trim().length < 8 ||
      requestId.trim().length > 128
    ) {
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
      if (
        existing.status === "pending" &&
        existing.initializationStatus === "initialized" &&
        existing.authorizationUrl
      ) {
        return { ...existing.toObject(), reused: true };
      }
      const error = new Error("Payment initialization requires verification or manual recovery");
      error.status = 409;
      error.reference = existing.reference;
      error.recoveryRequired = true;
      throw error;
    }

    const paymentId = new mongoose.Types.ObjectId();
    const reference = `uto_${paymentType}_${paymentId.toString()}`;
    let payment;
    try {
      payment = await Payment.create({
        _id: paymentId,
        userId,
        subscriptionId,
        amount,
        reference,
        requestId: normalizedRequestId,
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
          if (
            raced.status === "pending" &&
            raced.initializationStatus === "initialized" &&
            raced.authorizationUrl
          ) {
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

    try {
      const result = await initializePayment(
        email,
        amount,
        { ...metadata, paymentType, userId: String(userId) },
        reference
      );
      if (
        !result ||
        result.reference !== reference ||
        !result.authorization_url ||
        !result.access_code
      ) {
        throw new Error("Paystack returned an incomplete or mismatched initialization response");
      }

      payment.initializationStatus = "initialized";
      payment.initializedAt = new Date();
      payment.authorizationUrl = result.authorization_url;
      payment.accessCode = result.access_code;
      await payment.save();

      return {
        ...payment.toObject(),
        authorization_url: result.authorization_url,
        access_code: result.access_code,
        reused: false,
      };
    } catch (error) {
      payment.initializationStatus = "uncertain";
      payment.initializationError = String(
        error.message || "Unknown initialization error"
      ).slice(0, 500);

      try {
        await payment.save();
      } catch (_persistenceError) {
        const recovery = new Error(
          "Payment initialization may have reached Paystack and its recovery state could not be persisted. Do not initialize again; reconcile the existing reference."
        );
        recovery.status = 503;
        recovery.reference = reference;
        recovery.recoveryRequired = true;
        throw recovery;
      }

      const recovery = new Error(
        "Payment initialization outcome is uncertain; verify the existing reference before taking further action"
      );
      recovery.status = 502;
      recovery.reference = reference;
      recovery.recoveryRequired = true;
      throw recovery;
    }
  };
}

module.exports = createPaymentInitializationService;
