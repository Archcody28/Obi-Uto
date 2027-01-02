const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  _id: { type: String, default: "global" },
  activeRetryClaims: {
    type: [{ token: { type: String, required: true }, leaseExpiresAt: { type: Date, required: true } }],
    default: [],
  },
  retryAttemptTimestamps: { type: [{ token: { type: String, required: true }, at: { type: Date, required: true } }], default: [] },
}, { timestamps: true, autoIndex: false, versionKey: false });

module.exports = mongoose.model("PaymentFulfillmentWorkerState", schema);
