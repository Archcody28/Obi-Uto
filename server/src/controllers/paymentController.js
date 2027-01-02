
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

const PaymentEffect = require("../models/PaymentEffect");
const PaymentFulfillment = require("../models/PaymentFulfillment");
const PaymentFulfillmentWorkerState = require("../models/PaymentFulfillmentWorkerState");
const createPaymentFulfillmentQueue = require("../services/paymentFulfillmentQueue");
const enqueueVerifiedPayment = createPaymentFulfillmentQueue({ PaymentFulfillment });
const PurchaseIntent = require("../models/PurchaseIntent");
const createPaymentFulfillmentService = require("../services/paymentFulfillmentService");
const fulfillPayment = createPaymentFulfillmentService({
  mongoose: require("mongoose"), Payment, PaymentEffect, PaymentFulfillment, PurchaseIntent,
  UserSubscription, SubscriptionPlan, UserCoinWallet, User,
});
const createPaymentFulfillmentWorker = require("../services/paymentFulfillmentWorker");
const paymentFulfillmentWorker = createPaymentFulfillmentWorker({
  Payment,
  PaymentEffect,
  PaymentFulfillment,
  WorkerState: PaymentFulfillmentWorkerState,
  UserCoinWallet,
  UserSubscription,
  fulfillPayment,
  workerId: process.env.PAYMENT_FULFILLMENT_WORKER_ID || `api-${process.pid}`,
});

const createPaymentInitializationService = require(
  "../services/paymentInitializationService"
);

const createAndInitializePayment = createPaymentInitializationService({
  Payment,
  PurchaseIntent,
  initializePayment,
});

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
        planId,
      } = req.body;

      // Resolve the payment email from the authenticated account, not client input.
      const userId = req.user.id;
      const account = await User.findById(userId).select("email").lean();
      if (!account || !account.email) {
        return res.status(404).json({ message: "Payment account not found" });
      }
      const email = account.email;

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
        coins,
      } = req.body;

      // Resolve the payment email from the authenticated account, not client input.
      const userId = req.user.id;
      const account = await User.findById(userId).select("email").lean();
      if (!account || !account.email) {
        return res.status(404).json({ message: "Payment account not found" });
      }
      const email = account.email;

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
    const { reference } = req.params;
    try {

      const payment =
        await Payment.findOne({
          reference,
        });

      if (!payment || String(payment.userId) !== String(req.user.id)) {
        // Do not disclose whether another account's payment reference exists.
        return res
          .status(404)
          .json({
            message:
              "Payment not found",
          });
      }

      const data = await verifyPayment(reference);
      if (data.reference !== reference) {
        return res.status(202).json({
          message: "Gateway verification reference mismatch requires manual investigation",
          reference,
          recoveryRequired: true,
        });
      }
      if (data.status !== "success") {
        if (data.status === "failed") {
          // Never downgrade a payment whose financial effects have already
          // committed. A later contradictory gateway response is an
          // investigation case, not permission to reverse local fulfillment.
          if (payment.status === "success") {
            return res.status(202).json({
              message: "Gateway failure conflicts with completed payment; manual investigation required",
              reference,
              recoveryRequired: true,
            });
          }
          payment.status = "failed";
          await payment.save();
          return res.status(400).json({ message: "Payment not successful" });
        }
        return res.status(202).json({ message: "Payment verification is pending", reference, recoveryRequired: true });
      }
      // A gateway success must not silently reopen a payment already recorded
      // as failed. This conflict needs operator investigation, not fulfillment.
      if (payment.status === "failed") {
        return res.status(202).json({
          message: "Recorded failed payment conflicts with gateway success; manual investigation required",
          reference,
          recoveryRequired: true,
        });
      }
      if (data.currency !== "NGN") {
        return res.status(202).json({
          message: "Payment currency requires manual investigation",
          reference,
          recoveryRequired: true,
        });
      }
      if (data.amount !== payment.amount * 100) {
        // A successful gateway charge with an unexpected amount is not a
        // confirmed failed payment. Preserve it for controlled investigation.
        return res.status(202).json({
          message: "Payment amount requires manual investigation",
          reference,
          recoveryRequired: true,
        });
      }
      await enqueueVerifiedPayment(payment);
      const processed = await paymentFulfillmentWorker.processPayment(payment._id);
      if (processed.status !== "completed") {
        return res.status(503).json({ message: "Payment is queued for controlled recovery", reference, recoveryRequired: true });
      }
      const result = processed.result || { message: "Payment already fulfilled" };
      return res.json({ message: result.message, ...(result.wallet ? { wallet: result.wallet } : {}) });
    } catch (err) {
      return res.status(503).json({
        error: "Payment verification or fulfillment is not yet complete",
        reference,
        recoveryRequired: true,
      });
    }
  };
/*
 PAYSTACK WEBHOOK
*/

exports.handleWebhook = require("../services/createPaystackWebhookHandler")({
  Payment,
  enqueueVerifiedPayment,
});
