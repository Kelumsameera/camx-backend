import mongoose from "mongoose";

// A branch or warehouse. "main" always exists, even before it is saved here: see utils/locations.js.
const schema = new mongoose.Schema({
  code: { type: String, required: true, unique: true, match: [/^[a-z0-9][a-z0-9-]{1,19}$/, "A code uses 2 to 20 small letters, numbers or dashes."] },
  name: { type: String, required: [true, "Give the location a name."], trim: true, maxlength: 80 },
  kind: { type: String, enum: ["store", "warehouse"], default: "store" },
  address: { type: String, trim: true, maxlength: 200, default: "" },
  phone: { type: String, trim: true, maxlength: 30, default: "" },
  active: { type: Boolean, default: true },
}, { timestamps: true });

export default mongoose.models.Location || mongoose.model("Location", schema);
