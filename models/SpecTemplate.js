import mongoose from "mongoose";

const schema = new mongoose.Schema({
  name: { type: String, required: [true, "Give the template a name."], trim: true, maxlength: 80, unique: true },
  category: { type: mongoose.Schema.Types.ObjectId, ref: "Category", default: null },
  fields: { type: [{ type: String, trim: true, maxlength: 60 }], validate: [(list) => list.length > 0 && list.length <= 60 && new Set(list).size === list.length, "Add 1 to 60 different specification names."] },
}, { timestamps: true });

export default mongoose.models.SpecTemplate || mongoose.model("SpecTemplate", schema);
