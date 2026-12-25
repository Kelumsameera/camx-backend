import mongoose from "mongoose";
import crypto from "node:crypto";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import { calculateFinancials, cents, discountPercentage } from "./orderFinancials.js";

export function normalizeItems(rawItems) {
  if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > 50) throw new OrderError(400, "Cart must contain between 1 and 50 items.");
  const quantities = new Map();
  for (const item of rawItems) {
    if (!item || typeof item.productId !== "string" || !item.productId.trim() || item.productId.length > 150 || !Number.isSafeInteger(item.quantity) || item.quantity <= 0) throw new OrderError(400, "Each item requires a product ID and a positive integer quantity.");
    const id = item.productId.trim();
    const quantity = (quantities.get(id) || 0) + item.quantity;
    if (!Number.isSafeInteger(quantity)) throw new OrderError(400, "Invalid item quantity.");
    quantities.set(id, quantity);
  }
  return [...quantities].sort(([a], [b]) => a.localeCompare(b)).map(([productId, quantity]) => ({ productId, quantity }));
}

export class OrderError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; }
}

export function prepareCheckout(req, paymentMethod, bankTransfer) {
  const key = req.header("idempotency-key") ?? req.body.idempotencyKey;
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) throw new OrderError(400, "A valid Idempotency-Key (8–128 characters) is required.");
  const channel = req.checkoutChannel === "pos" ? "pos" : "customer";
  let identity = req.user?.email?.toLowerCase();
  if (!identity) {
    const guestSession = req.header("x-checkout-session");
    if (typeof guestSession !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(guestSession)) throw new OrderError(400, "A valid checkout session is required for guest checkout.");
    identity = `guest:${guestSession}`;
  }
  if (!process.env.SECRET_KEY) throw new OrderError(503, "Checkout is temporarily unavailable.");
  const scope = crypto.createHmac("sha256", process.env.SECRET_KEY).update(`${channel}:${identity}`).digest("hex");
  const items = normalizeItems(req.body.items);
  const text = (value, fallback = "") => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== "string" || value.length > 2000) throw new OrderError(400, "Invalid customer details.");
    return value.trim() || fallback;
  };
  const discountPercent = discountPercentage(req.body.discountPercent ?? 0);
  if (channel !== "pos" && discountPercent !== 0) throw new OrderError(400, "Customer checkout discounts are not supported.");
  const expectedTotal = req.body.expectedTotal;
  if (expectedTotal !== undefined) cents(expectedTotal, "Expected total");
  const customer = {
    name: text(req.body.name ?? req.body.customerName, "Walk-in Customer"),
    email: text(req.body.email, "pos-customer@store.local").toLowerCase(),
    phone: text(req.body.phone ?? req.body.customerPhone, "N/A"),
    address: text(req.body.address, channel === "pos" ? "Store Checkout" : "N/A"),
    city: text(req.body.city, channel === "pos" ? "POS" : "N/A"),
    district: text(req.body.district, channel === "pos" ? "POS" : "N/A"),
    notes: text(req.body.notes),
    customerName: text(req.body.customerName, "Walk-in Customer"),
    customerPhone: text(req.body.customerPhone),
  };
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify({ items, customer, paymentMethod, discountPercent, expectedTotal, bankTransfer: bankTransfer ? { transferReference: bankTransfer.transferReference, transferDate: bankTransfer.transferDate, transferredAmount: bankTransfer.transferredAmount, proofName: bankTransfer.proofName } : null })).digest("hex");
  return { key, scope, fingerprint, items, customer, discountPercent, expectedTotal, paymentMethod, bankTransfer, isPOS: channel === "pos", userEmail: req.user?.email?.toLowerCase() || null };
}

function replay(order, checkout) {
  if (order.requestFingerprint !== checkout.fingerprint) throw new OrderError(409, "This checkout key was already used with different order details. Start a new checkout.");
  return { order, replayed: true };
}

const transactionOptions = { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } };

export async function createOrderTransaction(checkout) {
  const identity = { idempotencyScope: checkout.scope, idempotencyKey: checkout.key };
  const existing = await Order.findOne(identity);
  if (existing) return replay(existing, checkout);
  // Wait for configured indexes before accepting concurrent writes.
  await Order.init();
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const prior = await Order.findOne(identity, null, { session });
      if (prior) { result = replay(prior, checkout); return; }
      if (checkout.bankTransfer && await Order.exists({ "bankTransfer.transferReference": checkout.bankTransfer.transferReference }, { session })) throw new OrderError(409, "This transfer reference has already been submitted.");
      const pricedProducts = [];
      const items = [];
      for (const item of checkout.items) {
        const product = await Product.findOneAndUpdate({ productId: item.productId, isAvailable: { $ne: false }, stock: { $gte: item.quantity } }, { $inc: { stock: -item.quantity } }, { session, returnDocument: "after" });
        if (!product) throw new OrderError(400, `Insufficient stock or unavailable product: ${item.productId}.`);
        if (product.stock === 0) await Product.updateOne({ productId: item.productId }, { $set: { isAvailable: false } }, { session });
        const price = Number(product.price);
        if (!Number.isFinite(price) || price < 0) throw new OrderError(409, "Product pricing is unavailable.");
        pricedProducts.push({ price, quantity: item.quantity, shippingOptions: product.shippingOptions });
        items.push({ productId: product.productId, name: product.name, quantity: item.quantity, unitPrice: price, image: product.images?.[0] || "" });
      }
      const financials = calculateFinancials(pricedProducts, { isPOS: checkout.isPOS, district: checkout.customer.district, discountPercent: checkout.discountPercent });
      if (checkout.expectedTotal !== undefined && cents(checkout.expectedTotal) !== cents(financials.total)) throw new OrderError(409, "Prices or delivery charges changed. Refresh your order quote before paying.");
      if (checkout.bankTransfer && cents(checkout.bankTransfer.transferredAmount) !== cents(financials.total)) throw new OrderError(400, "Transferred amount must match the server-calculated order total.");
      const order = new Order({
        orderId: `ORD-${crypto.randomUUID()}`,
        ...identity, requestFingerprint: checkout.fingerprint,
        ...checkout.customer, userEmail: checkout.userEmail,
        paymentMethod: checkout.paymentMethod, bankTransfer: checkout.bankTransfer,
        status: checkout.isPOS ? "COMPLETED" : "pending", paymentStatus: checkout.isPOS ? "Paid" : "Pending",
        ...financials, items, ...(checkout.isPOS ? { paidAt: new Date() } : {}),
      });
      await order.save({ session });
      result = { order, replayed: false };
    }, transactionOptions);
    return result;
  } catch (error) {
    // A concurrent winner owns the key; the aborted transaction changed no stock.
    if (error.code === 11000) {
      const winner = await Order.findOne(identity);
      if (winner) return replay(winner, checkout);
      throw new OrderError(409, "This transfer reference has already been submitted.");
    }
    if (error.code === 20 || error.codeName === "IllegalOperation") throw new OrderError(503, "Checkout requires a MongoDB replica set with transaction support.");
    throw error;
  } finally { await session.endSession(); }
}

export async function cancelOrderTransaction(orderId, actorEmail) {
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const order = await Order.findOne({ orderId }, null, { session });
      if (!order) throw new OrderError(404, "Order not found.");
      if (order.status === "cancelled" && order.stockRestored) { result = order; return; }
      if (["fulfilled", "COMPLETED"].includes(order.status) || order.paymentStatus === "Paid" || order.paymentStatus === "Chargedback") throw new OrderError(409, "Paid or fulfilled orders require a refund/return workflow before cancellation.");
      if (!order.stockRestored) {
        for (const item of order.items) {
          if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0) throw new OrderError(409, "Invalid historical order inventory; reconciliation required.");
          const update = await Product.updateOne({ productId: item.productId }, [{ $set: {
            isAvailable: { $cond: [{ $lte: ["$stock", 0] }, true, "$isAvailable"] },
            stock: { $add: ["$stock", item.quantity] },
          } }], { session, updatePipeline: true });
          if (update.matchedCount !== 1) throw new OrderError(409, "An order product no longer exists. Inventory reconciliation is required.");
        }
      }
      order.status = "cancelled";
      order.paymentStatus = "Cancelled";
      order.stockRestored = true;
      order.cancelledBy = actorEmail;
      order.cancelledAt = new Date();
      await order.save({ session });
      result = order;
    }, transactionOptions);
    return result;
  } finally { await session.endSession(); }
}
