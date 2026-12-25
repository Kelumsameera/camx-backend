import mongoose from "mongoose";

const amount = { type: Number, default: 0, min: 0 };
const schema = new mongoose.Schema({
  number: { type: String, required: true, unique: true },
  kind: { type: String, enum: ["quotation", "bulk", "business"], default: "quotation" },
  status: { type: String, enum: ["requested", "sent", "accepted", "declined", "ordered", "closed"], default: "requested" },
  tokenHash: { type: String, required: true, select: false },
  userEmail: { type: String, default: null, index: true },
  customer: { name: String, email: { type: String, required: true }, phone: String, company: String, address: String, city: String, district: String },
  message: { type: String, default: "", maxlength: 3000 },
  items: [{ _id: false, productId: { type: String, default: "" }, variantSku: { type: String, default: "" }, name: { type: String, required: true, maxlength: 200 }, quantity: { type: Number, required: true, min: 1, max: 100000 }, unitPrice: { type: Number, default: null, min: 0 } }],
  discount: amount, delivery: amount, subtotal: amount, total: amount,
  terms: { type: String, default: "", maxlength: 3000 },
  validUntil: { type: Date, default: null },
  orderId: { type: String, default: null },
  history: [{ _id: false, status: String, actorEmail: String, at: { type: Date, default: Date.now } }],
}, { timestamps: true });
schema.index({ status: 1, createdAt: -1 });

export default mongoose.models.Quote || mongoose.model("Quote", schema);
