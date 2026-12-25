import mongoose from "mongoose";

const schema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  draft: { type: mongoose.Schema.Types.Mixed, default: null },
  draftVersion: { type: Number, default: 0 }, // Rises on every save, so two editors cannot overwrite each other unnoticed.
  published: { type: mongoose.Schema.Types.Mixed, default: null },
  revision: { type: Number, default: 0 },
  publishedAt: Date,
  updatedBy: String,
}, { timestamps: true, minimize: false });

export default mongoose.models.ContentEntry || mongoose.model("ContentEntry", schema);
