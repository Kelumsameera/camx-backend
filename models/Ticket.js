import mongoose from "mongoose";

export const TICKET_TYPES = ["question", "order", "technical", "return", "warranty"];
export const TICKET_STATUS = ["open", "waiting", "resolved", "closed"]; // "waiting": we need something from the customer.
export const RETURN_REASONS = ["defective", "damaged", "wrong_item", "not_as_described", "changed_mind", "other"];
export const STAGES = ["requested", "approved", "received", "supplier", "done", "rejected"];
export const RESOLUTIONS = ["", "repaired", "replaced", "refunded", "returned_unrepaired"];

const schema = new mongoose.Schema({
  number: { type: String, required: true, unique: true },
  type: { type: String, enum: TICKET_TYPES, required: true },
  status: { type: String, enum: TICKET_STATUS, default: "open" },
  priority: { type: String, enum: ["normal", "high"], default: "normal" },
  assignedTo: { type: String, default: null },
  userEmail: { type: String, default: null, index: true },
  customer: { name: String, email: { type: String, required: true }, phone: String },
  subject: { type: String, required: true, maxlength: 200 },
  orderId: { type: String, default: null, index: true },
  item: { productId: String, variantSku: String, name: String, serial: String, quantity: Number },
  items: { type: [{ _id: false, productId: String, variantSku: String, name: String, quantity: Number }], default: undefined }, // Only when part of an order comes back.
  // Return or warranty claim. The RMA number exists only once a claim is approved.
  claim: {
    rma: { type: String, default: null }, stage: { type: String, enum: STAGES }, reason: { type: String, enum: RETURN_REASONS }, resolution: { type: String, enum: RESOLUTIONS, default: "" },
    warranty: { type: String, enum: ["valid", "ended", "unknown"] }, warrantyUntil: { type: Date, default: null },
    replacement: { type: new mongoose.Schema({ serial: String, location: String }, { _id: false }), default: undefined }, // The unit handed out from our own stock.
  },
  messages: [{
    from: { type: String, enum: ["customer", "staff"], required: true }, author: String, internal: { type: Boolean, default: false },
    body: { type: String, required: true, maxlength: 5000 }, at: { type: Date, default: Date.now },
    files: [{ _id: false, id: mongoose.Schema.Types.ObjectId, name: String, type: { type: String }, size: Number }],
  }],
  history: [{ _id: false, event: String, actorEmail: String, at: { type: Date, default: Date.now } }],
  lastMessageAt: { type: Date, default: Date.now },
}, { timestamps: true, optimisticConcurrency: true });
schema.index({ status: 1, lastMessageAt: -1 });

export default mongoose.models.Ticket || mongoose.model("Ticket", schema);
