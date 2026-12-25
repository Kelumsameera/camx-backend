import mongoose from "mongoose";

const text = (maxlength) => ({ type: String, default: "", trim: true, maxlength });

// A single document (key: "store") holds the public storefront settings.
const settingSchema = new mongoose.Schema(
  {
    key: { type: String, default: "store", unique: true },
    announcement: text(160),
    promoTitle: text(100),
    promoText: text(240),
    promoLink: text(300),
    contactPhone: text(30),
    contactEmail: text(254),
    contactAddress: text(200),
    shipping: {
      flatRate: { type: Number, min: 0 },
      freeThreshold: { type: Number, min: 0, default: null },
      districtRates: { type: Map, of: Number },
    },
    receipt: { width: { type: Number, enum: [58, 80] }, header: { type: String, maxlength: 600 }, footer: { type: String, maxlength: 600 }, showBarcode: Boolean },
    business: { legalName: text(150), registrationNumber: text(60), taxNumber: text(60), invoiceNote: text(1000) }, // Printed on invoices.
    operations: { alertEmail: text(254), returnDays: { type: Number, min: 0, max: 365 } }, // Never public.
    supportReplies: { type: [{ _id: false, title: String, body: String }], default: undefined }, // Answers staff send often.
    pcBuilder: { enabled: { type: Boolean, default: false }, slots: { type: Map, of: [{ type: mongoose.Schema.Types.ObjectId, ref: "Category" }] } }, // Which categories hold which PC part.
    marketing: { ga4: text(20), googleAds: text(20), googleAdsPurchase: text(60), metaPixel: text(20), googleVerification: text(100), metaVerification: text(100) },
    facebook: text(300),
    instagram: text(300),
    youtube: text(300),
    linkedin: text(300),
  },
  { timestamps: true },
);

export default mongoose.models.Setting || mongoose.model("Setting", settingSchema);
