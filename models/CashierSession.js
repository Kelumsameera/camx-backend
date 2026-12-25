import mongoose from "mongoose";

// Amounts are whole cents. Sales add to them inside the sale's own transaction, so a sale can never miss its session.
const cents = { type: Number, default: 0 };
const schema = new mongoose.Schema({
  cashierEmail: { type: String, required: true, lowercase: true },
  location: { type: String, default: "main" },
  status: { type: String, enum: ["open", "closed"], default: "open" },
  openingCents: { type: Number, required: true, min: 0 },
  cashCents: cents, cardCents: cents, sales: { type: Number, default: 0 }, inCents: cents, outCents: cents,
  movements: [{ _id: false, type: { type: String, enum: ["in", "out"] }, cents: Number, reason: String, at: { type: Date, default: Date.now } }],
  countedCents: { type: Number, default: null }, differenceCents: { type: Number, default: null },
  note: { type: String, default: "", maxlength: 500 },
  closedAt: { type: Date, default: null }, closedBy: String,
}, { timestamps: true });
schema.index({ cashierEmail: 1 }, { unique: true, partialFilterExpression: { status: "open" } });
schema.index({ createdAt: -1 });

export default mongoose.models.CashierSession || mongoose.model("CashierSession", schema);
