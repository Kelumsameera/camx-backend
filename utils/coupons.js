import Coupon from "../models/Coupon.js";
import Order from "../models/Order.js";
import { cents } from "./orderFinancials.js";

function fail(message) { const error = new Error(message); error.statusCode = 400; throw error; }

export function normalizeCouponCode(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{3,30}$/.test(value.trim())) fail("That coupon code is not valid.");
  return value.trim().toUpperCase();
}

export function couponDiscountCents(coupon, subtotalCents) {
  let discount = coupon.type === "percent" ? Math.round((subtotalCents * coupon.value) / 100) : cents(coupon.value, "Coupon value", 409);
  if (coupon.type === "percent" && coupon.maxDiscount) discount = Math.min(discount, cents(coupon.maxDiscount, "Coupon cap", 409));
  return Math.min(discount, subtotalCents);
}

// Validates a coupon for a cart. With `redeem`, also consumes one use in the caller's transaction.
export async function resolveCoupon(code, subtotalCents, { session = null, emails = [], redeem = false } = {}) {
  if (!code) return null;
  const coupon = await Coupon.findOne({ code }).session(session);
  const now = new Date();
  if (!coupon || !coupon.isActive || (coupon.startsAt && coupon.startsAt > now)) fail("That coupon code is not valid.");
  if (coupon.expiresAt && coupon.expiresAt <= now) fail("That coupon has expired.");
  if (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit) fail("That coupon has been fully redeemed.");
  if (subtotalCents < cents(coupon.minSubtotal, "Coupon minimum", 409)) fail(`This coupon needs a minimum order of LKR ${coupon.minSubtotal.toLocaleString("en-US")}.`);
  const known = emails.filter(Boolean);
  if (coupon.onePerCustomer && known.length) {
    const used = await Order.exists({ couponCode: code, status: { $ne: "cancelled" }, $or: [{ userEmail: { $in: known } }, { email: { $in: known } }] }).session(session);
    if (used) fail("You have already used this coupon.");
  }
  if (redeem) {
    // Writing the coupon document also serialises concurrent redemptions.
    const filter = { _id: coupon._id, isActive: true };
    if (coupon.usageLimit !== null) filter.usedCount = { $lt: coupon.usageLimit };
    const updated = await Coupon.updateOne(filter, { $inc: { usedCount: 1 } }, { session });
    if (updated.modifiedCount !== 1) fail("That coupon has been fully redeemed.");
  }
  return { code, discountCents: couponDiscountCents(coupon, subtotalCents) };
}
