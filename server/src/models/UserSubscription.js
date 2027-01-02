const mongoose =
  require("mongoose");

function rejectPaymentIdArray(value) {
  if (Array.isArray(value)) {
    throw new mongoose.Error.CastError("ObjectId", value, "paymentId");
  }
  return value;
}

const schema =
  new mongoose.Schema(
    {
      userId: {
        type:
          mongoose.Schema.Types.ObjectId,
        ref: "User",
      },

      // Optional for legacy subscriptions. Never infer attribution for records
      // that predate payment-linked subscription creation.
      paymentId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Payment",
        set: rejectPaymentIdArray,
      },

      planId: {
        type:
          mongoose.Schema.Types.ObjectId,
        ref:
          "SubscriptionPlan",
      },

      startDate: Date,

      endDate: Date,

      status: {
        type: String,
        enum: [
          "active",
          "expired",
          "cancelled",
        ],
        default: "active",
      },
    },
    {
      timestamps: true,
      autoIndex: false,
    }
  );

schema.index(
  { paymentId: 1 },
  {
    unique: true,
    partialFilterExpression: { paymentId: { $type: "objectId" } },
    name: "uniq_subscription_payment",
  }
);

module.exports =
  mongoose.model(
    "UserSubscription",
    schema
  );
