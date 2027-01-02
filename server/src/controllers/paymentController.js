const crypto = require("crypto");
const parsePaystackWebhookEvent = require("../services/parsePaystackWebhookEvent");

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
      if (data.status !== "success") {
        if (data.status === "failed") {
          payment.status = "failed";
          await payment.save();
          return res.status(400).json({ message: "Payment not successful" });
        }
        return res.status(202).json({ message: "Payment verification is pending", reference, recoveryRequired: true });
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

      const hash = crypto
        .createHmac("sha512", process.env.PAYSTACK_SECRET_KEY)
        .update(rawBody)
        .digest("hex");
      const expectedSignature = Buffer.from(hash, "hex");
      const receivedSignature = Buffer.from(String(signature), "hex");

      if (
        receivedSignature.length !== expectedSignature.length ||
        !crypto.timingSafeEqual(expectedSignature, receivedSignature)
      ) {
        return res
          .status(400)
          .json({
            error:
              "Invalid signature",
          });
      }

      let event;
      try {
        event = parsePaystackWebhookEvent(req.body);
      } catch (_error) {
        return res.status(400).json({ error: "Invalid webhook payload" });
      }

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

      if (status !== "success") {
        // A charge.success notification with a contradictory transaction
        // status is not safe to acknowledge or fulfill. Keep it retryable so
        // the discrepancy can be investigated rather than silently dropped.
        return res.status(503).json({
          received: false,
          retryable: true,
          error: "Charge event status requires investigation",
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

      if (amount !== payment.amount * 100) {
        // Do not acknowledge a successful but mismatched charge as fulfilled.
        // Keep the payment unresolved for reconciliation/manual investigation.
        return res.status(503).json({
          received: false,
          retryable: true,
          error: "Payment amount requires investigation",
        });
      }
      await enqueueVerifiedPayment(payment);
      const processed = await paymentFulfillmentWorker.processPayment(payment._id, { gateway: "paystack-webhook" });
      if (processed.status !== "completed") {
        return res.status(503).json({ received: false, retryable: true, error: "Payment fulfillment is queued for controlled recovery" });
      }
      return res.status(200).json({ received: true });
    } catch (err) {
      console.log(
        "Webhook error:",
        err.message
      );

      return res.status(503).json({ received: false, retryable: true, error: "Payment fulfillment is incomplete" });
    }
  };
