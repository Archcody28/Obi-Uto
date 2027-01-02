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

      // Bounded recent PaymentFulfillment.operationId markers. Runtime keeps only
      // the latest 256; the durable PaymentEffect ledger remains authoritative.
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
