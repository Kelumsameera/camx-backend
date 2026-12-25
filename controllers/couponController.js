import Coupon from "../models/Coupon.js";
import logger from "../utils/logger.js";

const number = (value) => (value === "" || value === null || value === undefined ? null : Number(value));

function readCoupon(body) {
  return {
    code: typeof body.code === "string" ? body.code.trim().toUpperCase() : undefined,
    description: typeof body.description === "string" ? body.description : "",
    type: body.type,
    value: Number(body.value),
    minSubtotal: number(body.minSubtotal) ?? 0,
    maxDiscount: number(body.maxDiscount),
    startsAt: body.startsAt || null,
    expiresAt: body.expiresAt || null,
    usageLimit: number(body.usageLimit),
    onePerCustomer: body.onePerCustomer === true,
    isActive: body.isActive !== false,
  };
}

function problem(data) {
  if (data.type === "percent" && data.value > 100) return "A percentage discount cannot be more than 100.";
  if (data.startsAt && data.expiresAt && new Date(data.expiresAt) <= new Date(data.startsAt)) return "The expiry must be after the start date.";
  return null;
}

function sendError(res, error) {
  if (error.code === 11000) return res.status(409).json({ success: false, message: "A coupon with that code already exists." });
  if (error.name === "ValidationError" || error.name === "CastError") return res.status(400).json({ success: false, message: "Check the coupon details: the code needs 3-30 letters, numbers, - or _, and amounts must be positive." });
  logger.error("Coupon error", error);
  return res.status(500).json({ success: false, message: "Unable to save the coupon." });
}

export async function listCoupons(req, res) {
  try { return res.json(await Coupon.find().sort({ createdAt: -1 }).limit(500)); }
  catch (error) { return sendError(res, error); }
}

export async function createCoupon(req, res) {
  const data = readCoupon(req.body);
  const message = problem(data);
  if (message) return res.status(400).json({ success: false, message });
  try { return res.status(201).json(await Coupon.create(data)); }
  catch (error) { return sendError(res, error); }
}

export async function updateCoupon(req, res) {
  const data = readCoupon(req.body);
  const message = problem(data);
  if (message) return res.status(400).json({ success: false, message });
  try {
    const coupon = await Coupon.findByIdAndUpdate(req.params.id, { $set: data }, { returnDocument: "after", runValidators: true });
    return coupon ? res.json(coupon) : res.status(404).json({ success: false, message: "Coupon not found." });
  } catch (error) { return sendError(res, error); }
}

export async function deleteCoupon(req, res) {
  try {
    const coupon = await Coupon.findByIdAndDelete(req.params.id);
    return coupon ? res.json({ success: true }) : res.status(404).json({ success: false, message: "Coupon not found." });
  } catch (error) { return sendError(res, error); }
}
