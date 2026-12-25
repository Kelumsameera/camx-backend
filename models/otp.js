import mongoose from "mongoose";

const otpSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    attempts: { type: Number, default: 0 },
    otp: {
      type: String,
      required: true,
      select: false,
    },
    createdAt: {
      type: Date,
      default: Date.now,
      expires: 600, // MongoDB TTL index: automatically deletes document after 10 minutes (600 seconds)
    },
  },
  {
    timestamps: true,
  },
);

const Otp = mongoose.models.Otp || mongoose.model("Otp", otpSchema);

export default Otp;
