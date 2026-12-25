import mongoose from "mongoose";

const schema = new mongoose.Schema({
  key: { type: String, required: true },
  number: { type: Number, required: true },
  data: { type: mongoose.Schema.Types.Mixed, required: true },
  note: { type: String, default: "", maxlength: 200 },
  actorEmail: String,
}, { timestamps: { createdAt: true, updatedAt: false }, minimize: false });
schema.index({ key: 1, number: -1 }, { unique: true });

export default mongoose.models.ContentRevision || mongoose.model("ContentRevision", schema);
