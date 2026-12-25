import mongoose from "mongoose";

const schema = new mongoose.Schema({
  productId: { type: String, required: true },
  variantSku: { type: String, default: "" },
  email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
}, { timestamps: { createdAt: true, updatedAt: false } });
schema.index({ productId: 1, variantSku: 1, email: 1 }, { unique: true });
schema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 86400 });

export default mongoose.models.StockAlert || mongoose.model("StockAlert", schema);
