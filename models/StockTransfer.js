import mongoose from "mongoose";

// Goods on their way from one location to another. Between sending and receiving they cannot be sold anywhere.
const schema = new mongoose.Schema({
  number: { type: String, required: true, unique: true },
  from: { type: String, required: true }, to: { type: String, required: true },
  status: { type: String, enum: ["requested", "sent", "received", "cancelled"], default: "requested" },
  items: [{ _id: false, productId: { type: String, required: true }, variantSku: { type: String, default: "" }, name: String, quantity: { type: Number, required: true, min: 1 }, received: { type: Number, default: null, min: 0 }, serials: [String], receivedSerials: { type: [String], default: undefined }, unitCost: { type: Number, min: 0 } }],
  note: { type: String, default: "", maxlength: 500 },
  receivedNote: { type: String, default: "", maxlength: 500 },
  requestedBy: String, sentBy: String, sentAt: Date, receivedBy: String, receivedAt: Date, cancelledBy: String,
}, { timestamps: true });
schema.index({ status: 1, createdAt: -1 });

export default mongoose.models.StockTransfer || mongoose.model("StockTransfer", schema);
