const mongoose = require("mongoose");

const schema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
    requestId: { type: String, required: true, trim: true, minlength: 8, maxlength: 128, immutable: true },
    paymentId: { type: mongoose.Schema.Types.ObjectId, ref: "Payment", required: true, immutable: true },
    paymentType: { type: String, enum: ["subscription", "coins"], required: true, immutable: true },
    amount: { type: Number, required: true, min: 0, immutable: true },
    currency: { type: String, required: true, default: "NGN", immutable: true },
    subscriptionId: { type: mongoose.Schema.Types.ObjectId, ref: "SubscriptionPlan", immutable: true },
    coinsPurchased: { type: Number, default: 0, min: 0, immutable: true },
    reference: { type: String, required: true, immutable: true },
    purchaseSnapshot: { type: mongoose.Schema.Types.Mixed, required: true, immutable: true },
    status: {
      type: String,
      enum: ["prepared", "payment_created", "initialization_attempting", "initialized", "uncertain", "completed", "manual_review"],
      default: "prepared",
      required: true,
    },
    statusUpdatedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, autoIndex: false }
);

schema.index(
  { userId: 1, paymentType: 1, requestId: 1 },
  { unique: true, name: "uniq_purchase_intent_request" }
);
schema.index({ paymentId: 1 }, { unique: true, name: "uniq_purchase_intent_payment" });
schema.index({ status: 1, statusUpdatedAt: 1 }, { name: "idx_purchase_intent_status" });

module.exports = mongoose.model("PurchaseIntent", schema);
