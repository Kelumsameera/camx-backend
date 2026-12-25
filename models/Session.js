import mongoose from "mongoose";

const sessionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    previousTokenHash: { type: String, default: null },
    previousValidUntil: { type: Date, default: null },
    rotatedAt: { type: Date, default: Date.now },
    userVersion: { type: Number, default: 0 },
    mfaPending: { type: Boolean, default: false }, // The password was right, the second step is still open.
    mfaAttempts: { type: Number, default: 0 },
    verifiedAt: { type: Date, default: Date.now }, // Last time the person proved who they are.
    method: { type: String, default: "password" },
    ip: String,
    device: String,
    lastSeenAt: { type: Date, default: Date.now },
    idleMs: { type: Number, required: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);
sessionSchema.index({ previousTokenHash: 1 }, { partialFilterExpression: { previousTokenHash: { $type: "string" } } });
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.models.Session || mongoose.model("Session", sessionSchema);
