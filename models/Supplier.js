import mongoose from "mongoose";

const text = (maxlength) => ({ type: String, default: "", trim: true, maxlength });
const schema = new mongoose.Schema({
  name: { type: String, required: [true, "Give the supplier a name."], trim: true, maxlength: 150, unique: true },
  contact: text(100), phone: text(30), email: text(254), address: text(300), notes: text(1000), active: { type: Boolean, default: true },
}, { timestamps: true });

export default mongoose.models.Supplier || mongoose.model("Supplier", schema);
