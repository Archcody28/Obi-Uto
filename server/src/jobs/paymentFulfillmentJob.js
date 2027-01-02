const cron = require("node-cron");
const Payment = require("../models/Payment");
const PaymentEffect = require("../models/PaymentEffect");
const PaymentFulfillment = require("../models/PaymentFulfillment");
const WorkerState = require("../models/PaymentFulfillmentWorkerState");
const createPaymentFulfillmentService = require("../services/paymentFulfillmentService");
const createPaymentFulfillmentWorker = require("../services/paymentFulfillmentWorker");
const UserSubscription = require("../models/UserSubscription");
const SubscriptionPlan = require("../models/SubscriptionPlan");
const UserCoinWallet = require("../models/UserCoinWallet");
const User = require("../models/User");

const fulfillPayment = createPaymentFulfillmentService({
  mongoose: require("mongoose"),
  Payment,
  PaymentEffect,
  PaymentFulfillment,
  PurchaseIntent: require("../models/PurchaseIntent"),
  UserSubscription,
  SubscriptionPlan,
  UserCoinWallet,
  User,
});

const worker = createPaymentFulfillmentWorker({
  Payment,
  PaymentEffect,
  PaymentFulfillment,
  WorkerState,
  fulfillPayment,
  workerId: process.env.PAYMENT_FULFILLMENT_WORKER_ID || `job-${process.pid}`,
});

let task = null;
let running = false;

async function runCycle() {
  if (running) return;
  running = true;
  try {
    const initial = await worker.processNext();
    if (initial && initial.status !== "completed") {
      console.warn("Payment fulfillment initial work requires attention:", initial.status);
    }
    const retry = await worker.processNextRetry();
    if (retry && retry.status !== "completed" && retry.status !== "failed") {
      console.warn("Payment fulfillment retry requires attention:", retry.status);
    }
  } catch (error) {
    console.error("Payment fulfillment worker cycle failed:", error.message);
  } finally {
    running = false;
  }
}

function startPaymentFulfillmentJob() {
  if (task) return task;
  // Database connection and read-only contract verification must complete before start.
  task = cron.schedule("* * * * *", runCycle);
  runCycle();
  console.log("Payment fulfillment worker scheduled (one initial item and one due retry per minute).");
  return task;
}

function stopPaymentFulfillmentJob() {
  if (task) {
    task.stop();
    task = null;
  }
}

module.exports = { startPaymentFulfillmentJob, stopPaymentFulfillmentJob, runCycle };
