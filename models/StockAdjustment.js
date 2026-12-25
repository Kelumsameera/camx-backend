import mongoose from "mongoose";

const schema = new mongoose.Schema({
  number: { type: String, required: true, unique: true },
  type: { type: String, enum: ["correction", "damaged", "returned", "supplier_return"], required: true },
  productId: { type: String, required: true }, variantSku: { type: String, default: "" }, name: String,
  location: { type: String, default: "main" },
  change: { type: Number, required: true },
  reason: { type: String, required: [true, "Give a reason."], trim: true, maxlength: 500 },
  serials: [String],
  status: { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
  requestedBy: String, decidedBy: String, decidedAt: Date,
}, { timestamps: true });
schema.index({ status: 1, createdAt: -1 });

export default mongoose.models.StockAdjustment || mongoose.model("StockAdjustment", schema);
