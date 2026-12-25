import mongoose from "mongoose";

const schema = new mongoose.Schema({
  url: { type: String, required: true, unique: true, maxlength: 500 },
  kind: { type: String, enum: ["image", "video"], default: "image" },
  alt: { type: String, default: "", maxlength: 200 },
  width: Number,
  height: Number,
  bytes: Number,
  uploadedBy: String,
}, { timestamps: true });
schema.index({ createdAt: -1 });

export default mongoose.models.MediaAsset || mongoose.model("MediaAsset", schema);
