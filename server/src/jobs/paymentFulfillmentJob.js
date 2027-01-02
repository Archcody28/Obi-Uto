const cron = require("node-cron");
const Payment = require("../models/Payment");
const PaymentEffect = require("../models/PaymentEffect");
const PaymentFulfillment = require("../models/PaymentFulfillment");
const WorkerState = require("../models/PaymentFulfillmentWorkerState");
const createPaymentFulfillmentService = require("../services/paymentFulfillmentService");
const createPaymentFulfillmentWorker = require("../services/paymentFulfillmentWorker");
const createPaymentFulfillmentReconciliationService = require("../services/paymentFulfillmentReconciliationService");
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
  UserCoinWallet,
  UserSubscription,
  fulfillPayment,
  workerId: process.env.PAYMENT_FULFILLMENT_WORKER_ID || `job-${process.pid}`,
});const reconciler = createPaymentFulfillmentReconciliationService({
  mongoose: require("mongoose"),
  Payment,
  PaymentEffect,
  PaymentFulfillment,
  UserCoinWallet,
  UserSubscription,
});

let initialTask = null;
let retryTask = null;
let initialRunning = false;
let retryRunning = false;

async function runInitialCycle() {
  if (initialRunning) return;
  initialRunning = true;
  try {
    const result = await worker.processNext();
    if (result && result.status !== "completed") {
      console.warn("Payment fulfillment initial work requires attention:", result.status);
    }    const reconciliation = await reconciler.reconcileNext();
    if (reconciliation && reconciliation.rollup === "uncertain") {
      console.warn("Payment fulfillment reconciliation found uncertain evidence.");
    }
  } catch (error) {
    console.error("Payment fulfillment initial worker cycle failed:", error.message);
  } finally {
    initialRunning = false;
  }
}

async function runRetryCycle() {
  if (retryRunning) return;
  retryRunning = true;
  try {
    const result = await worker.processNextRetry();
    if (result && result.status !== "completed" && result.status !== "failed") {
      console.warn("Payment fulfillment retry requires attention:", result.status);
    }
  } catch (error) {
    console.error("Payment fulfillment retry worker cycle failed:", error.message);
  } finally {
    retryRunning = false;
  }
}

async function runCycle() {
  await runInitialCycle();
  await runRetryCycle();
}

function startPaymentFulfillmentJob() {
  if (initialTask || retryTask) return { initialTask, retryTask };
  // Database connection and read-only contract verification must complete before start.
  initialTask = cron.schedule("* * * * *", runInitialCycle);
  retryTask = cron.schedule("*/5 * * * * *", runRetryCycle);
  runCycle();
  console.log("Payment fulfillment worker scheduled (initial scan every minute; retry scan every five seconds).");
  return { initialTask, retryTask };
}

function stopPaymentFulfillmentJob() {
  if (initialTask) initialTask.stop();
  if (retryTask) retryTask.stop();
  initialTask = null;
  retryTask = null;
}

module.exports = { startPaymentFulfillmentJob, stopPaymentFulfillmentJob, runCycle, runInitialCycle, runRetryCycle };
