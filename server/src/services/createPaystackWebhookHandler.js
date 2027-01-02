const parsePaystackWebhookEvent = require("./parsePaystackWebhookEvent");
const verifyPaystackWebhookSignature = require("./verifyPaystackWebhookSignature");

function createPaystackWebhookHandler({
  Payment,
  enqueueVerifiedPayment,
  verifySignature = verifyPaystackWebhookSignature,
  parseEvent = parsePaystackWebhookEvent,
  logger = console,
}) {
  if (!Payment || typeof Payment.findOne !== "function") {
    throw new Error("Payment model is required.");
  }
  if (typeof enqueueVerifiedPayment !== "function") {
    throw new Error("Durable payment enqueue function is required.");
  }

  return async function handleWebhook(req, res) {
    try {
      const signingSecrets = (process.env.PAYSTACK_WEBHOOK_SIGNING_SECRETS || "")
        .split(",").map((value) => value.trim()).filter(Boolean);
      const validSignature = verifySignature({
        rawBody: req.body,
        paystackSignature: req.headers["paystack-signature"],
        legacySignature: req.headers["x-paystack-signature"],
        signingSecrets,
        secretKey: process.env.PAYSTACK_SECRET_KEY,
      });
      if (!validSignature) {
        return res.status(401).json({ error: "Invalid or missing signature" });
      }

      let event;
      try {
        event = parseEvent(req.body);
      } catch (_error) {
        return res.status(400).json({ error: "Invalid webhook payload" });
      }

      if (event.event !== "charge.success") {
        return res.status(200).json({ received: true });
      }

      const { reference, status, amount, currency } = event.data;
      if (status !== "success") {
        return res.status(503).json({
          received: false,
          retryable: true,
          error: "Charge event status requires investigation",
        });
      }

      const payment = await Payment.findOne({ reference });
      if (!payment) {
        return res.status(404).json({ error: "Payment not found" });
      }

      // A previously recorded failed verification conflicts with this success
      // event. Do not silently reopen or fulfill it; leave it for investigation.
      if (payment.status === "failed") {
        return res.status(503).json({
          received: false,
          retryable: true,
          error: "Payment has a recorded failed status and requires investigation",
        });
      }

      if (currency !== "NGN") {
        return res.status(503).json({
          received: false,
          retryable: true,
          error: "Payment currency requires investigation",
        });
      }

      if (amount !== payment.amount * 100) {
        return res.status(503).json({
          received: false,
          retryable: true,
          error: "Payment amount requires investigation",
        });
      }

      // The durable queue is the acknowledgement boundary. Financial effects
      // are deliberately left to the scheduled worker, never awaited here.
      await enqueueVerifiedPayment(payment);
      return res.status(200).json({ received: true, queued: true });
    } catch (error) {
      logger.log("Webhook error:", error.message);
      return res.status(503).json({
        received: false,
        retryable: true,
        error: "Payment fulfillment is incomplete",
      });
    }
  };
}

module.exports = createPaystackWebhookHandler;
