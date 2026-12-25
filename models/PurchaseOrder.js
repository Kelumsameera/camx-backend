import mongoose from "mongoose";

const schema = new mongoose.Schema({
  number: { type: String, required: true, unique: true },
  supplier: { type: mongoose.Schema.Types.ObjectId, ref: "Supplier", required: true, index: true },
  supplierName: String,
  status: { type: String, enum: ["draft", "ordered", "partial", "received", "cancelled"], default: "draft" },
  items: [{ _id: false, productId: { type: String, required: true }, variantSku: { type: String, default: "" }, name: String, quantity: { type: Number, required: true, min: 1 }, received: { type: Number, default: 0, min: 0 }, unitCost: { type: Number, required: true, min: 0 } }],
  expectedAt: { type: Date, default: null },
  notes: { type: String, default: "", maxlength: 1000 },
  createdBy: String,
}, { timestamps: true, optimisticConcurrency: true });
schema.index({ status: 1, createdAt: -1 });

export default mongoose.models.PurchaseOrder || mongoose.model("PurchaseOrder", schema);
