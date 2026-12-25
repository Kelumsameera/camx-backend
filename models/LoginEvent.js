import mongoose from "mongoose";

const loginEventSchema = new mongoose.Schema(
  { userId: { type: mongoose.Schema.Types.ObjectId, default: null }, email: { type: String, required: true, lowercase: true }, outcome: { type: String, enum: ["success", "failed", "blocked", "mfa_failed"], required: true }, method: { type: String, default: "password" }, ip: String, device: String, at: { type: Date, default: Date.now } },
  { versionKey: false },
);
loginEventSchema.index({ userId: 1, at: -1 });
loginEventSchema.index({ email: 1, outcome: 1, at: -1 });
loginEventSchema.index({ at: 1 }, { expireAfterSeconds: 180 * 86400 });

export default mongoose.models.LoginEvent || mongoose.model("LoginEvent", loginEventSchema);
