import mongoose from "mongoose";
import { ORDER_STATUSES } from "../utils/orderStatus.js";

// ======================================
// ORDER ITEM SCHEMA
// ======================================

const orderItemSchema = new mongoose.Schema(
  {
    productId: {
      type: String,
      required: true,
    },
    name: {
      type: String,
      required: true,
    },
    variantSku: { type: String, default: "" },
    variantName: { type: String, default: "" },
    quantity: {
      type: Number,
      required: true,
      min: 1,
    },
    unitPrice: {
      type: Number,
      required: true,
      min: 0,
    },
    serials: { type: [String], default: undefined },
    warrantyMonths: { type: Number, default: null }, // What was promised when it was sold.
    preorder: { type: Boolean, default: false }, // Sold before it was in stock; stock is taken when it is prepared.
    locations: { type: [{ _id: false, location: String, quantity: Number }], default: undefined }, // Where the units were taken from.
    restockedQuantity: { type: Number, default: 0, min: 0 },
    image: {
      type: String,
      default: "",
    },
  },
  { _id: false },
);

// ======================================
// ORDER SCHEMA
// ======================================

const orderSchema = new mongoose.Schema(
  {
    orderId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    // Idempotency Key to prevent duplicate checkouts
    idempotencyKey: {
      type: String,
      sparse: true,
      index: true,
    },
    idempotencyScope: { type: String },
    requestFingerprint: { type: String },
    cancelledBy: { type: String },
    cancelledAt: { type: Date },
    paidAt: { type: Date },
    location: { type: String, default: null }, // The branch of a till sale.
    tillSession: { type: mongoose.Schema.Types.ObjectId, ref: "CashierSession", default: null, index: true },
    paymentAudit: [{ actorEmail: String, reason: String, verifiedAmount: Number, at: Date }],

    // USER (Online Orders)
    userEmail: {
      type: String,
      default: null,
      lowercase: true,
      trim: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    phone: {
      type: String,
      required: true,
      trim: true,
    },
    address: {
      type: String,
      required: true,
    },
    city: {
      type: String,
      required: true,
    },
    district: {
      type: String,
      required: true,
    },
    notes: {
      type: String,
      default: "",
    },

    paymentMethod: {
      type: String,
      enum: ["COD", "BANK_TRANSFER", "BankTransfer", "CASH", "CARD", "ONLINE"],
      default: "COD",
    },

    paymentStatus: {
      type: String,
      enum: ["Pending", "Paid", "Failed", "Cancelled", "Chargedback", "Refunded"],
      default: "Pending",
      index: true,
    },

    // PayHere gateway metadata
    bankTransfer: {
      type: new mongoose.Schema({
        transferReference: { type: String, required: true },
        transferDate: { type: String, required: true },
        transferredAmount: { type: Number, required: true, min: 0 },
        proofName: { type: String, default: null },
        verificationStatus: { type: String, enum: ["Pending", "Approved", "Rejected"], default: "Pending" },
        bankAccount: { bankName: String, accountName: String, accountNumber: String, branch: String },
        audit: [{ actorEmail: String, action: { type: String, enum: ["Approved", "Rejected"] }, reason: String, verifiedAmount: Number, at: { type: Date, default: Date.now } }],
      }, { _id: false }),
      default: undefined,
    },
    payhere: {
      paymentId: { type: String, default: null },
      method: { type: String, default: null },
      statusCode: { type: String, default: null },
    },

    stockRestored: {
      type: Boolean,
      default: false,
    },

    // Authoritative financial totals
    subtotal: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    shipping: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    total: {
      type: Number,
      required: true,
      min: 0,
    },

    // ORDER ITEMS
    items: {
      type: [orderItemSchema],
      required: true,
      validate: [(val) => val.length > 0, "Order must contain at least one item."],
    },

    // STATUS
    status: {
      type: String,
      enum: ORDER_STATUSES,
      default: "pending",
      index: true,
    },

    statusHistory: [{ _id: false, status: String, actorEmail: String, note: String, at: { type: Date, default: Date.now } }],
    courier: { type: String, default: "", trim: true, maxlength: 100 },
    trackingNumber: { type: String, default: "", trim: true, maxlength: 100 },
    couponCode: { type: String, default: null },
    refundedAt: { type: Date },
    refundReserved: { type: Number, default: 0, min: 0 }, // Requested, approved and completed refunds together.
    refundedAmount: { type: Number, default: 0, min: 0 },
    returnRequest: {
      type: new mongoose.Schema({ reason: { type: String, maxlength: 500 }, status: { type: String, enum: ["Requested", "Approved", "Rejected"], default: "Requested" }, items: { type: [{ _id: false, productId: String, variantSku: String, quantity: Number }], default: undefined }, requestedAt: { type: Date, default: Date.now }, resolvedAt: Date }, { _id: false }),
      default: undefined,
    },

    // Which campaign brought the shopper, kept only when they accepted analytics.
    attribution: { type: new mongoose.Schema({ source: String, medium: String, campaign: String, term: String, content: String }, { _id: false }), default: undefined },

    // POS FIELDS
    customerName: {
      type: String,
      default: "Walk-in Customer",
    },
    customerPhone: {
      type: String,
      default: "",
    },
    discountGiven: {
      type: Number,
      default: 0,
      min: 0,
    },
    discountPercent: { type: Number, min: 0, max: 100, default: 0 },
  },
  {
    timestamps: true,
  },
);

// Indexes for fast lookup and dashboard analytics
orderSchema.index({ userEmail: 1, createdAt: -1 });
orderSchema.index({ createdAt: -1 });
orderSchema.index({ couponCode: 1, userEmail: 1 }, { partialFilterExpression: { couponCode: { $type: "string" } } });
orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index({ idempotencyScope: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyScope: { $type: "string" }, idempotencyKey: { $type: "string" } } });
orderSchema.index({ "bankTransfer.transferReference": 1 }, { unique: true, partialFilterExpression: { "bankTransfer.transferReference": { $type: "string" } } });

const Order = mongoose.models.Order || mongoose.model("Order", orderSchema);

export default Order;
