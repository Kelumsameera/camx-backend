import mongoose from "mongoose";

const schema = new mongoose.Schema(
  {
    refundId: { type: String, required: true, unique: true },
    orderId: { type: String, required: true, index: true },
    transactionId: { type: mongoose.Schema.Types.ObjectId, default: null }, // Set when returning an unexpected payment.
    amount: { type: Number, required: true, min: 0.01 },
    reason: { type: String, required: true, maxlength: 500 },
    method: { type: String, enum: ["gateway", "bank", "cash", "other"], required: true },
    items: [{ _id: false, productId: String, variantSku: { type: String, default: "" }, quantity: Number, restock: { type: Boolean, default: false } }],
    status: { type: String, enum: ["requested", "approved", "processing", "completed", "failed", "rejected"], default: "requested" },
    reference: { type: String, default: "", maxlength: 120 },
    problem: { type: String, default: "" },
    requestedBy: String,
    completedAt: Date,
    audit: [{ _id: false, action: String, actorEmail: String, note: String, at: { type: Date, default: Date.now } }],
  },
  { timestamps: true },
);
schema.index({ status: 1, createdAt: -1 });

export default mongoose.models.Refund || mongoose.model("Refund", schema);
