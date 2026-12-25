import mongoose from "mongoose";

const auditLogSchema = new mongoose.Schema(
  { actorEmail: { type: String, required: true }, method: String, path: String, fields: [String], status: Number },
  { timestamps: { createdAt: true, updatedAt: false } },
);
auditLogSchema.index({ createdAt: -1 });

export default mongoose.models.AuditLog || mongoose.model("AuditLog", auditLogSchema);
