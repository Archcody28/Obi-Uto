const mongoose = require("mongoose");
const schema = new mongoose.Schema({
  paymentId: { type: mongoose.Schema.Types.ObjectId, ref: "Payment", required: true },
  effectType: { type: String, enum: ["coin_credit", "subscription_activation"], required: true },
  completedAt: { type: Date, required: true, default: Date.now },
}, { timestamps: true, autoIndex: false });
schema.index({ paymentId: 1, effectType: 1 }, { unique: true, name: "uniq_payment_effect" });
module.exports = mongoose.model("PaymentEffect", schema);
