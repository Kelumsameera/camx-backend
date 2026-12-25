import mongoose from "mongoose";
import { ROLES } from "../config/permissions.js";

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
    // False for accounts opened with Google, whose stored password is random and unknown to everyone.
    passwordSet: { type: Boolean, default: true },
    googleId: { type: String },
    // Registered but the email address was never confirmed; such an account cannot sign in yet.
    registrationPending: { type: Boolean, default: false },
    mfa: {
      enabled: { type: Boolean, default: false },
      secret: { type: String, select: false }, // Encrypted
      pendingSecret: { type: String, select: false },
      recoveryCodes: { type: [String], default: undefined, select: false }, // Keyed hashes
      lastStep: { type: Number, default: 0, select: false },
      enabledAt: Date,
    },
    role: {
      type: String,
      enum: ROLES,
      default: "customer",
    },
    location: { type: String, trim: true, maxlength: 20, default: "" }, // The only branch whose till this person may open. Empty: any.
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

userSchema.index({ googleId: 1 }, { unique: true, partialFilterExpression: { googleId: { $type: "string" } } });
userSchema.index({ role: 1 });

const User = mongoose.models.User || mongoose.model("User", userSchema);
export default User;
