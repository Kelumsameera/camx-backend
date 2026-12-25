import mongoose from "mongoose";
import crypto from "node:crypto";
import { isValidEmail } from "../middleware/validate.js";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import { resolveCoupon, normalizeCouponCode } from "./coupons.js";
import InventoryLog from "../models/InventoryLog.js";
import { notifyLowStock, notifyOrder } from "./mailer.js";
import { shippingConfig } from "./shipping.js";
import Coupon from "../models/Coupon.js";
import PaymentTransaction from "../models/PaymentTransaction.js";
import CashierSession from "../models/CashierSession.js";
import { readSerials, returnSerials, sellSerials } from "./serials.js";
import { changeStock } from "./stock.js";
import { listLocations, MAIN, placeStock } from "./locations.js";
import { takesPreorder } from "./productExtras.js";
import { allowedTransitions } from "./orderStatus.js";
import { calculateFinancials, cents, discountPercentage } from "./orderFinancials.js";

export function normalizeItems(rawItems) {
  if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > 50) throw new OrderError(400, "Cart must contain between 1 and 50 items.");
  const quantities = new Map();
  for (const item of rawItems) {
    if (!item || typeof item.productId !== "string" || !item.productId.trim() || item.productId.length > 150 || !Number.isSafeInteger(item.quantity) || item.quantity <= 0) throw new OrderError(400, "Each item requires a product ID and a positive integer quantity.");
    if (item.variantSku !== undefined && (typeof item.variantSku !== "string" || item.variantSku.length > 60)) throw new OrderError(400, "Invalid product option.");
    const id = JSON.stringify([item.productId.trim(), item.variantSku?.trim() || ""]);
    const quantity = (quantities.get(id) || 0) + item.quantity;
    if (!Number.isSafeInteger(quantity)) throw new OrderError(400, "Invalid item quantity.");
    quantities.set(id, quantity);
  }
  return [...quantities].sort(([a], [b]) => a.localeCompare(b)).map(([id, quantity]) => {
    const [productId, variantSku] = JSON.parse(id);
    return { productId, quantity, ...(variantSku ? { variantSku } : {}) };
  });
}

// The price and stock that apply to a cart line, or an OrderError explaining why it cannot be bought.
export function resolveLine(product, item) {
  const unavailable = () => { throw new OrderError(400, `Product unavailable or insufficient stock: ${product?.name || item.productId}.`); };
  if (!product || product.isAvailable === false || product.isPublished === false) unavailable();
  let source = product;
  if (product.variants?.length) {
    source = product.variants.find((variant) => variant.sku === item.variantSku);
    if (!source) throw new OrderError(400, `Please choose an option for ${product.name}.`);
  } else if (item.variantSku) throw new OrderError(400, `That option of ${product.name} is no longer available.`);
  const preorder = source.stock < item.quantity;
  if (preorder && !takesPreorder(product, item.quantity)) unavailable();
  return { preorder, price: Number(source.price), variantSku: item.variantSku || "", variantName: item.variantSku ? source.name : "", image: source.image || product.images?.[0] || "" };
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
  const serials = Object.fromEntries(channel === "pos" ? req.body.items.filter((item) => item.serials?.length).map((item) => [`${item.productId}|${item.variantSku || ""}`, readSerials(item.serials)]) : []);
  const text = (value, fallback = "") => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== "string" || value.length > 2000) throw new OrderError(400, "Invalid customer details.");
    return value.trim() || fallback;
  };
  const discountPercent = discountPercentage(req.body.discountPercent ?? 0);
  if (channel !== "pos" && discountPercent !== 0) throw new OrderError(400, "Customer checkout discounts are not supported.");
  const couponCode = channel === "pos" ? null : normalizeCouponCode(req.body.couponCode);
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
  if (channel !== "pos") {
    for (const field of ["name", "phone", "address", "city", "district"]) {
      if (typeof req.body[field] !== "string" || !req.body[field].trim()) throw new OrderError(400, `Please provide your ${field}.`);
    }
    if (!isValidEmail(req.body.email)) throw new OrderError(400, "Please provide a valid email address.");
    if (!/^\+?[\d\s()-]{9,20}$/.test(customer.phone)) throw new OrderError(400, "Please provide a valid phone number.");
  }
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify({ items, ...(Object.keys(serials).length ? { serials } : {}), customer, paymentMethod, discountPercent, expectedTotal, ...(couponCode ? { couponCode } : {}), bankTransfer: bankTransfer ? { transferReference: bankTransfer.transferReference, transferDate: bankTransfer.transferDate, transferredAmount: bankTransfer.transferredAmount, proofName: bankTransfer.proofName } : null })).digest("hex");
  return { key, scope, fingerprint, items, serials, customer, discountPercent, couponCode, expectedTotal, paymentMethod, bankTransfer, isPOS: channel === "pos", attribution: channel === "pos" ? undefined : readAttribution(req.body.attribution), userEmail: req.user?.email?.toLowerCase() || null };
}

function readAttribution(value) {
  if (!value || typeof value !== "object") return undefined;
  // Unusable values are dropped: marketing data must never stop an order.
  const entries = ["source", "medium", "campaign", "term", "content"].flatMap((name) => (typeof value[name] === "string" && /^[\p{L}\p{N} ._|+/:-]{1,100}$/u.test(value[name].trim()) ? [[name, value[name].trim()]] : []));
  return entries.some(([name]) => name === "source") ? Object.fromEntries(entries) : undefined;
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
  await Promise.all([Order.init(), InventoryLog.init()]);
  const shipping = checkout.isPOS ? null : await shippingConfig();
  const session = await mongoose.startSession();
  let result;
  let lowStock = [];
  try {
    await session.withTransaction(async () => {
      const prior = await Order.findOne(identity, null, { session });
      if (prior) { result = replay(prior, checkout); return; }
      if (checkout.bankTransfer && await Order.exists({ "bankTransfer.transferReference": checkout.bankTransfer.transferReference }, { session })) throw new OrderError(409, "This transfer reference has already been submitted.");
      const movements = [];
      const crossed = [];
      const pricedProducts = [];
      const tracked = new Set();
      const items = [];
      // A till sells what is in its own branch. An online order is filled from wherever the goods are.
      const open = checkout.isPOS ? await CashierSession.findOne({ cashierEmail: checkout.userEmail, status: "open" }).session(session) : null;
      if (checkout.isPOS && !open) throw new OrderError(409, "Open your till before selling.");
      const branch = open ? open.location || MAIN : undefined;
      for (const item of checkout.items) {
        const line = resolveLine(await Product.findOne({ productId: item.productId }, null, { session }), item);
        if (line.preorder) {
          const taken = await Product.updateOne({ productId: item.productId, "preorder.enabled": true, "preorder.remaining": { $gte: item.quantity } }, { $inc: { "preorder.remaining": -item.quantity } }, { session });
          if (taken.modifiedCount !== 1) throw new OrderError(400, `Pre-orders are full: ${item.productId}.`);
        }
        const filter = line.preorder ? { productId: item.productId } : { productId: item.productId, stock: { $gte: item.quantity }, ...(line.variantSku ? { variants: { $elemMatch: { sku: line.variantSku, stock: { $gte: item.quantity } } } } : {}) };
        const product = line.preorder ? await Product.findOne(filter, null, { session }) : await Product.findOneAndUpdate(filter, { $inc: { stock: -item.quantity, ...(line.variantSku ? { "variants.$.stock": -item.quantity } : {}) } }, { session, returnDocument: "after" }).select("+stockElsewhere");
        if (!product) throw new OrderError(400, `Product unavailable or insufficient stock: ${item.productId}.`);
        const level = product.reorderLevel ?? 5;
        if (!line.preorder && product.stock <= level && product.stock + item.quantity > level) crossed.push({ name: product.name, stock: product.stock });
        const parts = line.preorder ? undefined : await placeStock({ product, variantSku: line.variantSku, change: -item.quantity, location: branch, session });
        for (const part of parts || []) movements.push({ productId: item.productId, productName: product.name, variantSku: line.variantSku, change: -part.quantity, location: part.location, reason: "order", actorEmail: checkout.userEmail });
        if (product.stock === 0 && !product.preorder?.enabled) await Product.updateOne({ productId: item.productId }, { $set: { isAvailable: false } }, { session });
        if (product.trackSerials) tracked.add(product.productId);
        const price = checkout.agreed ? checkout.agreed.prices[`${item.productId}|${line.variantSku}`] : line.price;
        if (!Number.isFinite(price) || price < 0) throw new OrderError(409, "Product pricing is unavailable.");
        pricedProducts.push({ price, quantity: item.quantity, shippingOptions: product.shippingOptions });
        items.push({ productId: product.productId, name: product.name, variantSku: line.variantSku, variantName: line.variantName, quantity: item.quantity, unitPrice: price, image: line.image, preorder: line.preorder, locations: parts, warrantyMonths: product.warranty?.months || null });
      }
      if (checkout.isPOS) for (const item of items) {
        const wanted = checkout.serials?.[`${item.productId}|${item.variantSku}`] || [];
        if ((wanted.length || tracked.has(item.productId)) && wanted.length !== item.quantity) throw new OrderError(400, `Scan ${item.quantity} serial number${item.quantity === 1 ? "" : "s"} for ${item.name}.`);
        if (wanted.length) item.serials = wanted;
      }
      const subtotalCents = pricedProducts.reduce((sum, product) => sum + cents(product.price, "Product price", 409) * product.quantity, 0);
      const coupon = await resolveCoupon(checkout.couponCode, subtotalCents, { session, emails: [checkout.userEmail, checkout.customer.email], redeem: true });
      const financials = calculateFinancials(pricedProducts, checkout.agreed ? { shipping: { flatRate: checkout.agreed.delivery }, couponCents: cents(checkout.agreed.discount), district: checkout.customer.district } : { shipping, couponCents: coupon?.discountCents || 0, isPOS: checkout.isPOS, district: checkout.customer.district, discountPercent: checkout.discountPercent });
      if (checkout.expectedTotal !== undefined && cents(checkout.expectedTotal) !== cents(financials.total)) throw new OrderError(409, "Prices or delivery charges changed. Refresh your order quote before paying.");
      if (checkout.bankTransfer && cents(checkout.bankTransfer.transferredAmount) !== cents(financials.total)) throw new OrderError(400, "Transferred amount must match the server-calculated order total.");
      const orderId = `ORD-${crypto.randomUUID()}`;
      let till = null;
      if (checkout.isPOS) {
        // Counted in the same transaction as the sale, so closing the till and selling can never miss each other.
        till = await CashierSession.findOneAndUpdate({ cashierEmail: checkout.userEmail, status: "open" }, { $inc: { sales: 1, [checkout.paymentMethod === "CARD" ? "cardCents" : "cashCents"]: cents(financials.total) } }, { session, returnDocument: "after" });
        if (!till) throw new OrderError(409, "Open your till before selling.");
        for (const item of items) if (item.serials) await sellSerials({ serials: item.serials, item, orderId, session, actorEmail: checkout.userEmail });
      }
      const order = new Order({
        orderId, tillSession: till?._id || null, location: branch || null,
        ...identity, requestFingerprint: checkout.fingerprint,
        attribution: checkout.attribution,
        ...checkout.customer, userEmail: checkout.userEmail,
        paymentMethod: checkout.paymentMethod, bankTransfer: checkout.bankTransfer,
        status: checkout.isPOS ? "COMPLETED" : "pending", paymentStatus: checkout.isPOS ? "Paid" : "Pending",
        couponCode: coupon?.code || null, statusHistory: [{ status: checkout.isPOS ? "COMPLETED" : "pending" }],
        ...financials, items, ...(checkout.isPOS ? { paidAt: new Date() } : {}),
      });
      await order.save({ session });
      await InventoryLog.insertMany(movements.map((entry) => ({ ...entry, orderId: order.orderId })), { session });
      if (!checkout.isPOS) await notifyOrder(order, session);
      else await PaymentTransaction.create([{ orderId: order.orderId, provider: checkout.paymentMethod === "CARD" ? "card_terminal" : "cash", kind: "payment", status: "completed", amount: order.total, actorEmail: checkout.userEmail, eventKey: `till:${order.orderId}` }], { session });
      result = { order, replayed: false };
      lowStock = crossed;
    }, transactionOptions);
    notifyLowStock(lowStock);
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

// Puts sold units back. `lines` limits it to some of them; each unit can only come back once.
export async function restockItems(order, lines, session, actorEmail, reason = "refunded") {
  // Orders restocked before quantities were tracked only carry the flag.
  if (order.stockRestored && lines.length) throw new OrderError(409, "Those items were already returned to stock.");
  const open = new Set((await listLocations()).filter((entry) => entry.active).map((entry) => entry.code));
  for (const line of lines) {
    const item = order.items.find((entry) => entry.productId === line.productId && (entry.variantSku || "") === (line.variantSku || ""));
    if (!item || !Number.isSafeInteger(line.quantity) || line.quantity <= 0 || line.quantity > item.quantity - (item.restockedQuantity || 0)) throw new OrderError(409, "Those items were already returned to stock.");
    if (item.preorder) { // Nothing was taken from stock yet, only a pre-order place.
      await Product.updateOne({ productId: item.productId }, { $inc: { "preorder.remaining": line.quantity } }, { session });
      item.restockedQuantity = (item.restockedQuantity || 0) + line.quantity;
      continue;
    }
    const product = await Product.findOneAndUpdate({ productId: item.productId }, [{ $set: {
      isAvailable: { $cond: [{ $lte: ["$stock", 0] }, true, "$isAvailable"] },
      stock: { $add: ["$stock", line.quantity] },
      ...(item.variantSku ? { variants: { $map: { input: "$variants", as: "variant", in: { $cond: [{ $eq: ["$$variant.sku", item.variantSku] }, { $mergeObjects: ["$$variant", { stock: { $add: ["$$variant.stock", line.quantity] } }] }, "$$variant"] } } } } : {}),
    } }], { session, updatePipeline: true, returnDocument: "after" }).select("+stockElsewhere");
    if (!product) throw new OrderError(409, "An order product no longer exists. Inventory reconciliation is required.");
    // Units go back where they came from, or to the main store when that branch has closed.
    let skip = item.restockedQuantity || 0;
    let left = line.quantity;
    const parts = {};
    for (const { location, quantity } of item.locations?.length ? item.locations : [{ location: MAIN, quantity: item.quantity }]) {
      const units = Math.min(left, Math.max(0, quantity - skip));
      skip = Math.max(0, skip - quantity);
      left -= units;
      const code = open.has(location) ? location : MAIN;
      if (units) parts[code] = (parts[code] || 0) + units;
    }
    let current = product;
    for (const [location, quantity] of Object.entries(parts)) {
      await placeStock({ product: current, variantSku: item.variantSku || "", change: quantity, location, session });
      current = await Product.findOne({ productId: item.productId }).select("+stockElsewhere").session(session);
      await InventoryLog.create([{ productId: item.productId, productName: item.name, variantSku: item.variantSku || "", change: quantity, location, reason, orderId: order.orderId, actorEmail }], { session });
    }
    item.restockedQuantity = (item.restockedQuantity || 0) + line.quantity;
    if (item.serials?.length && item.restockedQuantity >= item.quantity) await returnSerials(order, item, session, actorEmail);
  }
  order.stockRestored = order.items.every((item) => (item.restockedQuantity || 0) >= item.quantity);
}
const restoreInventory = (order, session, reason, actorEmail) => restockItems(order, order.items.map((item) => ({ productId: item.productId, variantSku: item.variantSku, quantity: item.quantity - (item.restockedQuantity || 0) })).filter((line) => line.quantity > 0), session, actorEmail, reason);

// Takes stock and the coupon again for an order that timed out. Returns false, changing nothing, if anything is sold out.
export async function reserveAgain(order, session) {
  if (!order.stockRestored) return false;
  if (order.items.some((item) => item.preorder)) return false; // Pre-order places are not taken again automatically.
  for (const item of order.items) {
    const product = await Product.findOne({ productId: item.productId }).session(session);
    const source = item.variantSku ? product?.variants.find((variant) => variant.sku === item.variantSku) : product;
    if (!source || source.stock < item.quantity) return false;
  }
  for (const item of order.items) {
    const product = await Product.findOneAndUpdate({ productId: item.productId, ...(item.variantSku ? { "variants.sku": item.variantSku } : {}) }, { $inc: { stock: -item.quantity, ...(item.variantSku ? { "variants.$.stock": -item.quantity } : {}) } }, { session, returnDocument: "after" }).select("+stockElsewhere");
    item.locations = await placeStock({ product, variantSku: item.variantSku || "", change: -item.quantity, session });
    if (product.stock === 0) await Product.updateOne({ productId: item.productId }, { $set: { isAvailable: false } }, { session });
    await InventoryLog.insertMany(item.locations.map((part) => ({ productId: item.productId, productName: item.name, variantSku: item.variantSku || "", change: -part.quantity, location: part.location, reason: "order", orderId: order.orderId, actorEmail: "system" })), { session });
    item.restockedQuantity = 0;
  }
  if (order.couponCode) await Coupon.updateOne({ code: order.couponCode }, { $inc: { usedCount: 1 } }, { session });
  Object.assign(order, { stockRestored: false, cancelledBy: undefined, cancelledAt: undefined });
  return true;
}

async function inOrderTransaction(filter, work) {
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const order = await Order.findOne(filter, null, { session });
      if (!order) throw new OrderError(404, "Order not found.");
      const before = order.status;
      await work(order, session);
      await order.save({ session });
      if (order.status !== before) await notifyOrder(order, session);
      result = order;
    }, transactionOptions);
    return result;
  } finally { await session.endSession(); }
}

// `userEmail` limits a cancellation to that customer's own order while it is still pending.
export async function cancelOrderTransaction(orderId, actorEmail, { userEmail, note, onlyUnpaidCard } = {}) {
  return inOrderTransaction({ orderId, ...(userEmail ? { userEmail } : {}) }, async (order, session) => {
    if (order.status === "cancelled" && order.stockRestored) return;
    if (onlyUnpaidCard && (order.status !== "pending" || order.paymentStatus !== "Pending")) throw new OrderError(409, "Order was already settled.");
    if (userEmail && order.status !== "pending") throw new OrderError(409, "This order is already being processed. Please contact us to change it.");
    if (order.status !== "cancelled" && !allowedTransitions(order).includes("cancelled")) throw new OrderError(409, "Paid, shipped or completed orders must be refunded instead of cancelled.");
    if (!order.stockRestored) await restoreInventory(order, session, "cancelled", actorEmail);
    if (order.couponCode) await Coupon.updateOne({ code: order.couponCode, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } }, { session });
    order.status = "cancelled";
    order.paymentStatus = "Cancelled";
    order.cancelledBy = actorEmail;
    order.cancelledAt = new Date();
    order.statusHistory.push({ status: "cancelled", actorEmail, note });
  });
}

export async function returnOrderTransaction(orderId, actorEmail, { note, restock }) {
  return inOrderTransaction({ orderId }, async (order, session) => {
    if (!allowedTransitions(order).includes("returned")) throw new OrderError(409, "Only delivered orders can be returned.");
    if (restock && !order.stockRestored) await restoreInventory(order, session, "returned", actorEmail);
    order.status = "returned";
    if (order.returnRequest) { order.returnRequest.status = "Approved"; order.returnRequest.resolvedAt = new Date(); }
    order.statusHistory.push({ status: "returned", actorEmail, note });
  });
}

// Frees the stock held by a card order that was never paid. Safe to call repeatedly.
export async function releaseUnpaidOrder(orderId, note) {
  const order = await Order.findOne({ orderId, paymentMethod: "CARD", status: "pending", paymentStatus: "Pending" });
  if (!order) return null;
  try { return await cancelOrderTransaction(orderId, "system", { note, onlyUnpaidCard: true }); }
  catch (error) { if (error.statusCode === 409) return null; throw error; }
}

// Moves an order one step on. Preparing it takes the stock of pre-ordered items, so it waits until they have arrived.
export async function advanceOrder(orderId, status, actorEmail, { note, courier, trackingNumber }) {
  return inOrderTransaction({ orderId }, async (order, session) => {
    if (!allowedTransitions(order).includes(status)) throw new OrderError(409, `This order cannot move from ${order.status} to ${status}. Check its payment and current status.`);
    if (["processing", "packed", "shipped"].includes(status)) for (const item of order.items.filter((entry) => entry.preorder)) {
      item.locations = (await changeStock({ productId: item.productId, variantSku: item.variantSku, change: -item.quantity, location: null, reason: "preorder", session, actorEmail, reference: order.orderId })).parts;
      item.preorder = false;
    }
    order.status = status;
    if (status === "shipped") Object.assign(order, { courier, trackingNumber });
    order.statusHistory.push({ status, actorEmail, note });
  });
}
