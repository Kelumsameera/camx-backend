import mongoose from "mongoose";

// One line per money movement or gateway message. Lines are added, never edited, apart from `refundId`.
const schema = new mongoose.Schema(
  {
    orderId: { type: String, required: true, index: true },
    provider: { type: String, enum: ["payhere", "bank_transfer", "cod", "cash", "card_terminal", "manual"], required: true },
    kind: { type: String, enum: ["payment", "refund", "chargeback", "notice"], required: true },
    // "unexpected": money arrived for an order that could not take it, so staff must send it back.
    status: { type: String, enum: ["completed", "pending", "failed", "cancelled", "unexpected"], required: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: "LKR" },
    providerRef: { type: String, default: "" },
    method: { type: String, default: "" },
    note: { type: String, default: "", maxlength: 500 },
    actorEmail: { type: String, default: null },
    refundId: { type: String, default: null },
    eventKey: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
schema.index({ eventKey: 1 }, { unique: true, partialFilterExpression: { eventKey: { $type: "string" } } });
schema.index({ createdAt: -1 });
schema.index({ status: 1, createdAt: -1 });

export default mongoose.models.PaymentTransaction || mongoose.model("PaymentTransaction", schema);
