import mongoose from "mongoose";

const inventoryLogSchema = new mongoose.Schema(
  {
    productId: { type: String, required: true, index: true },
    productName: String,
    variantSku: { type: String, default: "" },
    change: { type: Number, required: true },
    reason: { type: String, enum: ["order", "cancelled", "returned", "refunded", "adjustment", "created", "bundle", "preorder", "received", "damaged", "supplier_return"], required: true },
    orderId: { type: String, default: null },
    reference: { type: String, default: "" },
    note: { type: String, default: "", maxlength: 500 },
    unitCost: { type: Number, min: 0 },
    actorEmail: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
inventoryLogSchema.index({ createdAt: -1 });

export default mongoose.models.InventoryLog || mongoose.model("InventoryLog", inventoryLogSchema);
