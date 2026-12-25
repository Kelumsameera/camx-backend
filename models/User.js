import mongoose from "mongoose";

const addressSchema = new mongoose.Schema({
  label: { type: String, trim: true, maxlength: 40, default: "Home" },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  phone: { type: String, required: true, trim: true, maxlength: 20 },
  address: { type: String, required: true, trim: true, maxlength: 300 },
  city: { type: String, required: true, trim: true, maxlength: 100 },
  district: { type: String, required: true, trim: true, maxlength: 100 },
  isDefault: { type: Boolean, default: false },
});

const userSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    firstName: {
      type: String,
      required: true,
      trim: true,
    },
    lastName: {
      type: String,
      required: true,
      trim: true,
    },
    password: {
      type: String,
      required: true,
      select: false, // Prevents password hash leakage in normal queries
    },
    tokenVersion: { type: Number, default: 0 },
    role: {
      type: String,
      enum: ["customer", "admin", "user"],
      default: "customer",
    },
    isBlocked: {
      type: Boolean,
      default: false,
      index: true,
    },
    isEmailVerified: {
      type: Boolean,
      default: false,
    },
    phone: { type: String, trim: true, maxlength: 20, default: "" },
    addresses: { type: [addressSchema], default: [], validate: [(list) => list.length <= 10, "You can save up to 10 addresses."] },
    // Only references are stored; names, prices and stock are always read from products.
    cart: { type: [{ _id: false, productId: String, variantSku: { type: String, default: "" }, quantity: { type: Number, min: 1 } }], default: [], select: false },
    wishlist: { type: [String], default: [], select: false },
    image: {
      type: String,
      required: true,
      default: "default-profile-picture.jpg",
    },
  },
  {
    timestamps: true,
  },
);

const User = mongoose.models.User || mongoose.model("User", userSchema);
export default User;
