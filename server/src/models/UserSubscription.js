const mongoose =
  require("mongoose");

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
        validate: {
          validator(value) {
            return value == null || (
              !Array.isArray(value) && mongoose.isValidObjectId(value)
            );
          },
          message: "paymentId must be a scalar Payment ObjectId.",
        },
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

// Schema declaration only. The controlled migration must enforce scalar
// integrity with a collection validator before activating this partial index.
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
