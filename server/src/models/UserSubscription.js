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

      paymentId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Payment",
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

module.exports =
  mongoose.model(
    "UserSubscription",
    schema
  );