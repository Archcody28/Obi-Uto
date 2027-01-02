const mongoose = require("mongoose");

const schema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    subscriptionId: { type: mongoose.Schema.Types.ObjectId },
    purchaseIntentId: { type: mongoose.Schema.Types.ObjectId, ref: "PurchaseIntent", immutable: true },
    amount: Number,
    reference: { type: String, unique: true },
    requestId: { type: String, trim: true },
    status: { type: String, enum: ["pending", "success", "failed"], default: "pending" },
    initializationStatus: {
      type: String,
      enum: ["not_started", "attempting", "initialized", "uncertain", "rejected"],
      default: "not_started",
    },
    initializationAttemptedAt: Date,
    initializedAt: Date,
    initializationError: { type: String, maxlength: 500 },
    authorizationUrl: String,
    accessCode: String,
    gateway: { type: String, default: "paystack" },
    paymentType: { type: String, enum: ["subscription", "coins"], default: "subscription" },
    coinsPurchased: { type: Number, default: 0 },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, autoIndex: false }
);

schema.index(
  { requestId: 1, userId: 1, paymentType: 1 },
  {
    unique: true,
    partialFilterExpression: { requestId: { $type: "string" } },
    name: "uniq_payment_request_user_type",
  }
);
schema.index({ purchaseIntentId: 1 }, { unique: true, sparse: true, name: "uniq_payment_purchase_intent" });
schema.index({ status: 1 }, { name: "idx_payment_status" });
schema.index({ status: 1, _id: 1 }, { name: "idx_payment_status_id" });

module.exports = mongoose.model("Payment", schema);
