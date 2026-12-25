import mongoose from "mongoose";

// Goods received note: what really arrived. Never edited; mistakes are corrected with a stock adjustment.
const schema = new mongoose.Schema({
  number: { type: String, required: true, unique: true },
  key: { type: String, required: true, unique: true }, // Stops a repeated click from receiving the goods twice.
  purchaseOrder: { type: mongoose.Schema.Types.ObjectId, ref: "PurchaseOrder", required: true, index: true },
  orderNumber: String, supplierName: String,
  items: [{ _id: false, productId: String, variantSku: String, name: String, quantity: Number, unitCost: Number, serials: [String] }],
  location: { type: String, default: "main" },
  supplierInvoice: { type: String, default: "", maxlength: 100 },
  note: { type: String, default: "", maxlength: 1000 },
  receivedBy: String,
}, { timestamps: { createdAt: true, updatedAt: false } });

export default mongoose.models.GoodsReceipt || mongoose.model("GoodsReceipt", schema);
