import mongoose from "mongoose";

const emailJobSchema = new mongoose.Schema(
  {
    to: { type: String, required: true, lowercase: true, trim: true },
    template: { type: String, required: true },
    subject: { type: String, default: "" },
    payload: { type: String, default: null, select: false }, // Encrypted; removed once sent because it can hold one-time codes.
    status: { type: String, enum: ["pending", "sending", "sent", "failed", "expired", "cancelled"], default: "pending" },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    lockedUntil: { type: Date, default: null },
    validUntil: { type: Date, required: true }, // An old code or notice is worse than none.
    dedupeKey: { type: String },
    reference: { type: String, default: "" },
    lastError: { type: String, default: "" },
    sentAt: Date,
    purgeAt: Date,
  },
  { timestamps: true },
);
emailJobSchema.index({ status: 1, nextAttemptAt: 1 });
emailJobSchema.index({ createdAt: -1 });
emailJobSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: "string" } } });
emailJobSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.models.EmailJob || mongoose.model("EmailJob", emailJobSchema);
