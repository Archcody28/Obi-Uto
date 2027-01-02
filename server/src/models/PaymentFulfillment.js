const mongoose = require("mongoose");

function enforceScalarObjectId(schema, pathName) {
  const path = schema.path(pathName);
  const originalCast = path.cast;
  path.cast = function castScalarObjectId(value) {
    if (Array.isArray(value)) {
      throw new mongoose.Error.CastError("ObjectId", value, pathName);
    }
    return originalCast.apply(this, arguments);
  };
}

const schema = new mongoose.Schema(
  {
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Payment",
      required: true,
      immutable: true,
    },
    operationId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      immutable: true,
    },
    paymentType: {
      type: String,
      enum: ["subscription", "coins"],
      required: true,
      immutable: true,
    },
    amount: { type: Number, required: true, min: 0, immutable: true },
    currency: { type: String, required: true, default: "NGN", immutable: true },
    coinsPurchased: { type: Number, default: 0, min: 0, immutable: true },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SubscriptionPlan",
      immutable: true,
    },
    reference: { type: String, required: true, immutable: true },
    status: {
      type: String,
      enum: ["pending", "claimed", "in_progress", "completed", "failed", "manual_review"],
      default: "pending",
      required: true,
    },
    lastOutcome: { type: String, default: null },
    attemptCount: { type: Number, min: 0, default: 0 },
    attemptHistory: { type: [mongoose.Schema.Types.Mixed], default: [] },
    nextAttemptAt: { type: Date, default: null },
    claimedBy: { type: String, default: null },
    claimedAt: { type: Date, default: null },
    claimGeneration: { type: Number, min: 0, default: 0 },
    leaseExpiresAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    failureReason: { type: String, default: null },
    manualReview: { type: Boolean, default: false },
    reconciliationOutcomes: {
      type: mongoose.Schema.Types.Mixed,
      default: () => ({}),
    },
    reconciliationRollup: {
      type: String,
      enum: ["all_satisfied", "all_missing", "partially_applied", "uncertain", null],
      default: null,
    },
    reconciledAt: { type: Date, default: null },
    reconciledBy: { type: String, default: null },
    reconciliationEvidence: {
      type: mongoose.Schema.Types.Mixed,
      default: () => ({}),
    },
    reconciliationHistory: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },
  },
  { timestamps: true, autoIndex: false }
);

enforceScalarObjectId(schema, "paymentId");
enforceScalarObjectId(schema, "operationId");

schema.index({ paymentId: 1 }, { unique: true, name: "uniq_payment_fulfillment_payment" });
schema.index({ operationId: 1 }, { unique: true, name: "uniq_payment_fulfillment_operation" });
schema.index({ status: 1 }, { name: "idx_payment_fulfillment_status" });
schema.index({ status: 1, leaseExpiresAt: 1 }, { name: "idx_payment_fulfillment_status_lease" });
schema.index({ status: 1, nextAttemptAt: 1 }, { name: "idx_payment_fulfillment_status_retry" });
schema.index({ status: 1, reconciledAt: 1, createdAt: 1 }, { name: "idx_payment_fulfillment_status_reconcile" });

module.exports = mongoose.model("PaymentFulfillment", schema);
