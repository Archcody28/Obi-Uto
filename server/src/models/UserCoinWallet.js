const mongoose =
  require("mongoose");

const schema =
  new mongoose.Schema(
    {
      userId: {
        type:
          mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
        unique: true,
      },

      coins: {
        type: Number,
        default: 0,
      },

      totalPurchased: {
        type: Number,
        default: 0,
      },

      totalSpent: {
        type: Number,
        default: 0,
      },

      // Stable PaymentFulfillment.operationId markers. Runtime credit logic
      // will consume these in its separately approved implementation phase.
      appliedCreditOperations: {
        type: [mongoose.Schema.Types.ObjectId],
        default: [],
      },
    },
    {
      timestamps: true,
      autoIndex: false,
    }
  );

module.exports =
  mongoose.model(
    "UserCoinWallet",
    schema
  );
