const Payment =
  require("../models/Payment");

const UserSubscription =
  require("../models/UserSubscription");

const SubscriptionPlan =
  require("../models/SubscriptionPlan");

const UserCoinWallet =
  require("../models/UserCoinWallet");

const User =
  require("../models/User");

const {
  initializePayment,
  verifyPayment,
} = require(
  "../services/paystackService"
);

async function createAndInitializePayment({
  userId, email, amount, paymentType, subscriptionId,
  coinsPurchased, metadata, requestId,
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

  const mongoose = require("mongoose");
  const paymentId = new mongoose.Types.ObjectId();
  const reference = `uto_${paymentType}_${paymentId.toString()}`;
  let payment;
  try {
    payment = await Payment.create({
      _id: paymentId, userId, subscriptionId, amount, reference,
      requestId: normalizedRequestId, paymentType,
      coinsPurchased: coinsPurchased || 0, metadata,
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

  try {
    const result = await initializePayment(
      email, amount, { ...metadata, paymentType, userId: String(userId) }, reference
    );
    if (!result || result.reference !== reference || !result.authorization_url || !result.access_code) {
      throw new Error("Paystack returned an incomplete initialization response");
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
    payment.initializationError = String(error.message || "Unknown initialization error").slice(0, 500);
    try {
      await payment.save();
    } catch (persistenceError) {
      const recovery = new Error(
        "Payment initialization may have reached Paystack and its recovery state could not be persisted. Do not initialize again; reconcile the existing reference."
      );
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
}



/*
 Coin Packages
*/

const COIN_PACKAGES = {
  100: 1000,
  250: 2000,
  700: 5000,
  1500: 10000,
  4000: 25000,
};

/*
 SUBSCRIPTIONS
*/

exports.createCheckout =
  async (req, res) => {
    try {
      const {
        email,
        planId,
      } = req.body;

      // userId from authenticated context - never trust client
      const userId = req.user.id;

      // Validate plan server-side
      const plan =
        await SubscriptionPlan.findById(
          planId
        );

      if (!plan || !plan.active) {
        return res
          .status(400)
          .json({
            message:
              "Invalid subscription plan",
          });
      }

      // Server determines the amount - never trust client
      const amount = plan.price;

      const payment = await createAndInitializePayment({
        userId, email, amount, paymentType: "subscription",
        subscriptionId: planId, metadata: { planId },
        requestId: req.get("Idempotency-Key") || req.body.requestId,
      });
      res.json(payment);
    } catch (err) {
      res.status(err.status || 500).json({
        error: err.message,
        ...(err.reference ? { reference: err.reference } : {}),
        ...(err.recoveryRequired ? { recoveryRequired: true } : {}),
      });
    }
  };

/*
 COIN PURCHASE
*/

exports.purchaseCoins =
  async (req, res) => {
    try {
      const {
        email,
        coins,
      } = req.body;

      // userId from authenticated context - never trust client
      const userId = req.user.id;

      // Server determines the amount from package - never trust client
      const amount =
        COIN_PACKAGES[
          coins
        ];

      if (!amount) {
        return res
          .status(400)
          .json({
            message:
              "Invalid package",
          });
      }

      const payment = await createAndInitializePayment({
        userId, email, amount, paymentType: "coins",
        coinsPurchased: coins, metadata: { coins },
        requestId: req.get("Idempotency-Key") || req.body.requestId,
      });
      res.json(payment);
    } catch (err) {
      res.status(err.status || 500).json({
        error: err.message,
        ...(err.reference ? { reference: err.reference } : {}),
        ...(err.recoveryRequired ? { recoveryRequired: true } : {}),
      });
    }
  };

/*
 VERIFY
*/

exports.verifyCheckout =
  async (req, res) => {
    try {
      const {
        reference,
      } = req.params;

      const payment =
        await Payment.findOne({
          reference,
        });

      if (!payment) {
        return res
          .status(404)
          .json({
            message:
              "Payment not found",
          });
      }

      /*
       Prevent duplicates
      */

      if (
        payment.status ===
        "success"
      ) {
        return res.json({
          message:
            "Already verified",
        });
      }

      const data =
        await verifyPayment(
          reference
        );

      if (
        data.status !==
        "success"
      ) {
        payment.status = "failed";
        await payment.save();

        return res
          .status(400)
          .json({
            message:
              "Payment not successful",
          });
      }

      // Verify the amount matches what we expect
      // Paystack returns amount in kobo (amount * 100)
      const paystackAmount = data.amount;
      if (paystackAmount !== payment.amount * 100) {
        payment.status = "failed";
        await payment.save();

        return res
          .status(400)
          .json({
            message:
              "Payment amount mismatch",
          });
      }

      payment.status =
        "success";

      await payment.save();

      /*
       SUBSCRIPTIONS
      */

      if (
        payment.paymentType ===
        "subscription"
      ) {
        const plan =
          await SubscriptionPlan.findById(
            payment.subscriptionId
          );

        if (plan) {
          // Create UserSubscription record
          await UserSubscription.create(
            {
              userId:
                payment.userId,

              planId:
                payment.subscriptionId,

              startDate:
                new Date(),

              endDate:
                new Date(
                  Date.now() +
                    plan.durationDays *
                      86400000
                ),

              status: "active",
            }
          );

          // Update user's subscription state to premium
          await User.findByIdAndUpdate(
            payment.userId,
            {
              subscription: "premium",
            }
          );
        }

        return res.json({
          message:
            "Payment verified - premium activated",
        });
      }

      /*
       COINS
      */

      if (
        payment.paymentType ===
        "coins"
      ) {
        const wallet =
          await UserCoinWallet.findOneAndUpdate(
            {
              userId:
                payment.userId,
            },
            {
              $inc: {
                coins:
                  payment.coinsPurchased,

                totalPurchased:
                  payment.coinsPurchased,
              },
            },
            {
              new: true,

              upsert: true,
            }
          );

        return res.json({
          message:
            "Coins credited",

          wallet,
        });
      }

      res.json({
        message:
          "Payment verified",
      });
    } catch (err) {
      res.status(500).json({
        error:
          err.message,
      });
    }
  };
/*
 PAYSTACK WEBHOOK
*/

exports.handleWebhook =
  async (req, res) => {
    try {
      // Verify webhook signature
      const signature =
        req.headers[
          "x-paystack-signature"
        ];

      if (!signature) {
        return res
          .status(400)
          .json({
            error:
              "Missing signature",
          });
      }

      // HMAC the raw request bytes. req.body is a Buffer here
      // (express.raw); JSON.stringify would serialize {"type":"Buffer",...}
      // and reject every genuine Paystack signature.
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(JSON.stringify(req.body ?? {}));

      const hash =
        require("crypto")
          .createHmac(
            "sha512",
            process.env.PAYSTACK_SECRET_KEY
          )
          .update(
            rawBody
          )
          .digest("hex");

      if (hash !== signature) {
        return res
          .status(400)
          .json({
            error:
              "Invalid signature",
          });
      }

      const event = req.body;

      // Only process successful charge events
      if (
        event.event !==
        "charge.success"
      ) {
        return res
          .status(200)
          .json({
            received: true,
          });
      }

      const {
        reference,
        status,
        amount,
      } = event.data;

      if (
        status !== "success" ||
        !reference
      ) {
        return res
          .status(200)
          .json({
            received: true,
          });
      }

      // Find the payment record
      const payment =
        await Payment.findOne({
          reference,
        });

      if (!payment) {
        return res
          .status(404)
          .json({
            error:
              "Payment not found",
          });
      }

      // Idempotency: already processed
      if (
        payment.status ===
        "success"
      ) {
        return res
          .status(200)
          .json({
            received: true,
          });
      }

      // Verify amount matches
      // Paystack returns amount in kobo
      if (
        amount !==
        payment.amount * 100
      ) {
        payment.status = "failed";
        await payment.save();

        return res
          .status(200)
          .json({
            received: true,
          });
      }

      // Mark payment as successful
      payment.status = "success";
      payment.gateway =
        "paystack-webhook";

      await payment.save();

      /*
       SUBSCRIPTIONS
      */

      if (
        payment.paymentType ===
        "subscription"
      ) {
        const plan =
          await SubscriptionPlan.findById(
            payment.subscriptionId
          );

        if (plan) {
          // Create UserSubscription record
          await UserSubscription.create(
            {
              userId:
                payment.userId,

              planId:
                payment.subscriptionId,

              startDate:
                new Date(),

              endDate:
                new Date(
                  Date.now() +
                    plan.durationDays *
                      86400000
                ),

              status: "active",
            }
          );

          // Update user's subscription state to premium
          await User.findByIdAndUpdate(
            payment.userId,
            {
              subscription:
                "premium",
            }
          );
        }
      }

      /*
       COINS
      */

      if (
        payment.paymentType ===
        "coins"
      ) {
        await UserCoinWallet.findOneAndUpdate(
          {
            userId:
              payment.userId,
          },
          {
            $inc: {
              coins:
                payment.coinsPurchased,

              totalPurchased:
                payment.coinsPurchased,
            },
          },
          {
            new: true,

            upsert: true,
          }
        );
      }

      res
        .status(200)
        .json({
          received: true,
        });
    } catch (err) {
      console.log(
        "Webhook error:",
        err.message
      );

      res.status(200).json({
        received: true,
      });
    }
  };
