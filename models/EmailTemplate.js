import mongoose from "mongoose";

// Wording changed by the shop. Anything not stored here uses emails/templates.js.
const emailTemplateSchema = new mongoose.Schema(
  { key: { type: String, required: true, unique: true }, subject: { type: String, required: true, maxlength: 200 }, heading: { type: String, required: true, maxlength: 200 }, body: { type: String, required: true, maxlength: 5000 }, enabled: { type: Boolean, default: true }, updatedBy: String },
  { timestamps: true },
);
export default mongoose.models.EmailTemplate || mongoose.model("EmailTemplate", emailTemplateSchema);
