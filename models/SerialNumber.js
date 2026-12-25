import mongoose from "mongoose";

const schema = new mongoose.Schema({
  serial: { type: String, required: true, uppercase: true, trim: true, maxlength: 80 },
  productId: { type: String, required: true }, variantSku: { type: String, default: "" }, productName: String,
  status: { type: String, enum: ["in_stock", "sold", "faulty", "supplier", "transit", "missing"], default: "in_stock" },
  location: { type: String, default: "main" },
  receipt: { type: String, default: "" },
  orderId: { type: String, default: null, index: true },
  soldAt: { type: Date, default: null },
  warrantyUntil: { type: Date, default: null },
  history: [{ _id: false, status: String, reference: String, actorEmail: String, at: { type: Date, default: Date.now } }],
}, { timestamps: true });
schema.index({ productId: 1, serial: 1 }, { unique: true });
schema.index({ serial: 1 });

export default mongoose.models.SerialNumber || mongoose.model("SerialNumber", schema);
