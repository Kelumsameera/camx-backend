import bcrypt from "bcrypt";
import mongoose from "mongoose";
import User from "../models/User.js";
import Product from "../models/Product.js";
import Order from "../models/Order.js";
import { signToken } from "./userController.js";
import { sanitizeText } from "../utils/xssSanitizer.js";
import logger from "../utils/logger.js";

const PHONE = /^\+?[\d\s()-]{9,20}$/;
const bad = (res, message) => res.status(400).json({ success: false, message });

function sendError(res, error) {
  if (error.name === "ValidationError") return bad(res, Object.values(error.errors)[0]?.message || "Check the details and try again.");
  logger.error("Account error", error);
  return res.status(500).json({ success: false, message: "Unable to update your account." });
}

export function profileOf(user) {
  const { _id, email, firstName, lastName, role, isEmailVerified, isBlocked, image, phone, addresses } = user;
  return { _id, id: _id, email, firstName, lastName, role, isEmailVerified, isBlocked, image, phone: phone || "", addresses: addresses || [] };
}

export async function getProfile(req, res) {
  try { return res.json(profileOf(await User.findById(req.user._id))); }
  catch (error) { return sendError(res, error); }
}

export async function updateProfile(req, res) {
  const { firstName, lastName, phone = "" } = req.body;
  if (![firstName, lastName].every((value) => typeof value === "string" && value.trim() && value.length <= 80)) return bad(res, "First and last name are required.");
  if (typeof phone !== "string" || (phone.trim() && !PHONE.test(phone.trim()))) return bad(res, "Enter a valid phone number.");
  try {
    const user = await User.findByIdAndUpdate(req.user._id, { $set: { firstName: sanitizeText(firstName), lastName: sanitizeText(lastName), phone: phone.trim() } }, { returnDocument: "after", runValidators: true });
    return res.json(profileOf(user));
  } catch (error) { return sendError(res, error); }
}

export async function changePassword(req, res) {
  const { currentPassword, newPassword } = req.body;
  if (typeof currentPassword !== "string" || typeof newPassword !== "string") return bad(res, "Enter your current and new password.");
  if (newPassword.length < 8 || newPassword.length > 72) return bad(res, "The new password must be 8 to 72 characters.");
  try {
    const user = await User.findById(req.user._id).select("+password");
    if (!(await bcrypt.compare(currentPassword, user.password))) return bad(res, "Your current password is incorrect.");
    user.password = await bcrypt.hash(newPassword, 10);
    user.tokenVersion = (user.tokenVersion ?? 0) + 1; // Signs out every other session.
    await user.save();
    return res.json({ success: true, message: "Password changed.", token: signToken(user) });
  } catch (error) { return sendError(res, error); }
}

function readAddress(body) {
  const address = {};
  for (const field of ["label", "name", "phone", "address", "city", "district"]) {
    if (typeof body[field] === "string") address[field] = sanitizeText(body[field]);
    if (field !== "label" && !address[field]) return null;
  }
  return PHONE.test(address.phone) ? { ...address, label: address.label || "Home", isDefault: body.isDefault === true } : null;
}

export async function saveAddress(req, res) {
  const data = readAddress(req.body);
  if (!data) return bad(res, "Fill in every address field and use a valid phone number.");
  try {
    const user = await User.findById(req.user._id);
    let entry;
    if (req.params.addressId) {
      entry = user.addresses.id(req.params.addressId);
      if (!entry) return res.status(404).json({ success: false, message: "Address not found." });
      entry.set(data);
    } else {
      user.addresses.push(data);
      entry = user.addresses[user.addresses.length - 1];
    }
    if (data.isDefault) user.addresses.forEach((item) => { item.isDefault = item === entry; });
    else if (!user.addresses.some((item) => item.isDefault)) user.addresses[0].isDefault = true;
    await user.save();
    return res.json(user.addresses);
  } catch (error) { return sendError(res, error); }
}

export async function deleteAddress(req, res) {
  try {
    const user = await User.findById(req.user._id);
    const entry = user.addresses.id(req.params.addressId);
    if (!entry) return res.status(404).json({ success: false, message: "Address not found." });
    entry.deleteOne();
    if (user.addresses.length && !user.addresses.some((item) => item.isDefault)) user.addresses[0].isDefault = true;
    await user.save();
    return res.json(user.addresses);
  } catch (error) { return sendError(res, error); }
}

// Joins saved references with live product data; deleted products drop out.
async function hydrateBag(user) {
  const ids = [...new Set([...user.cart.map((item) => item.productId), ...user.wishlist])];
  const products = new Map((await Product.find({ productId: { $in: ids } }).select("productId name price labelPrice stock images isAvailable isPublished brand variants")).map((product) => [product.productId, product]));
  const sellable = (product) => product.isAvailable !== false && product.isPublished !== false;
  const line = (item) => {
    const product = products.get(item.productId);
    const variant = product.variants.find((option) => option.sku === item.variantSku);
    if (product.variants.length && !variant) return null; // The chosen option was removed.
    return { ...view(product), quantity: item.quantity, ...(variant ? { variantSku: variant.sku, variantName: variant.name, price: variant.price, labelPrice: variant.labelPrice, stock: sellable(product) ? variant.stock : 0, image: variant.image || product.images[0] } : {}) };
  };
  const view = (product) => ({ _id: product._id, productId: product.productId, name: product.name, price: product.price, labelPrice: product.labelPrice, image: product.images[0], stock: sellable(product) ? product.stock : 0, brand: product.brand, hasVariants: product.variants.length > 0 });
  return {
    cart: user.cart.filter((item) => products.has(item.productId)).map(line).filter(Boolean),
    wishlist: user.wishlist.filter((id) => products.has(id)).map((id) => view(products.get(id))),
  };
}

export async function getBag(req, res) {
  try { return res.json(await hydrateBag(await User.findById(req.user._id).select("+cart +wishlist"))); }
  catch (error) { return sendError(res, error); }
}

const keyOf = (item) => JSON.stringify([item.productId, item.variantSku || ""]);

// `merge: true` (sent once after sign-in) combines the guest bag with the saved one.
export async function saveBag(req, res) {
  const { cart, wishlist, merge } = req.body;
  if (!Array.isArray(cart) || !Array.isArray(wishlist) || cart.length > 50 || wishlist.length > 200) return bad(res, "Invalid cart.");
  const validId = (id) => typeof id === "string" && id.length > 0 && id.length <= 150;
  if (!wishlist.every(validId) || !cart.every((item) => item && validId(item.productId) && (item.variantSku === undefined || (typeof item.variantSku === "string" && item.variantSku.length <= 60)) && Number.isSafeInteger(item.quantity) && item.quantity > 0 && item.quantity <= 999)) return bad(res, "Invalid cart.");
  try {
    const session = await mongoose.startSession();
    let user;
    try {
      await session.withTransaction(async () => {
        user = await User.findById(req.user._id).select("+cart +wishlist").session(session);
        const quantities = new Map(cart.map((item) => [keyOf(item), item.quantity]));
        // Take the larger quantity so repeating a merge can never inflate the cart.
        if (merge === true) for (const item of user.cart) quantities.set(keyOf(item), Math.max(item.quantity, quantities.get(keyOf(item)) || 0));
        user.cart = [...quantities].slice(0, 50).map(([key, quantity]) => { const [productId, variantSku] = JSON.parse(key); return { productId, variantSku, quantity }; });
        user.wishlist = [...new Set([...wishlist, ...(merge === true ? user.wishlist : [])])].slice(0, 200);
        await user.save({ session });
      });
    } finally { await session.endSession(); }
    return res.json(await hydrateBag(user));
  } catch (error) { return sendError(res, error); }
}

// Personal data is erased; orders stay for accounting, detached from the account.
export async function deleteAccount(req, res) {
  if (req.user.role === "admin") return bad(res, "Admin accounts cannot be deleted here.");
  if (typeof req.body.confirmEmail !== "string" || req.body.confirmEmail.trim().toLowerCase() !== req.user.email) return bad(res, "Type your email address to confirm.");
  try {
    const open = await Order.exists({ userEmail: req.user.email, status: { $in: ["pending", "paid", "confirmed", "processing", "packed", "shipped"] } });
    if (open) return res.status(409).json({ success: false, message: "You have an order in progress. You can delete your account once it is delivered or cancelled." });
    await User.deleteOne({ _id: req.user._id });
    return res.json({ success: true, message: "Your account was deleted." });
  } catch (error) { return sendError(res, error); }
}
