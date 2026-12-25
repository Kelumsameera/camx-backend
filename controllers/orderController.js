import mongoose from "mongoose";
import { recordPayment } from "../utils/settlement.js";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import User from "../models/User.js";
import { can } from "../middleware/auth.js";
import logger from "../utils/logger.js";
import { generateCsv } from "../utils/csvSanitizer.js";
import { parsePagination } from "../middleware/validate.js";
import { getBankAccount, parseTransferDetails } from "../utils/bankTransfer.js";
import { returnWindowDays } from "../utils/storeSettings.js";
import { prepareCheckout, createOrderTransaction, cancelOrderTransaction, returnOrderTransaction, advanceOrder, normalizeItems, resolveLine } from "../utils/orderTransactions.js";

import { allowedTransitions, TARGET_STATUSES } from "../utils/orderStatus.js";
import { normalizeCouponCode, resolveCoupon } from "../utils/coupons.js";
import { payhereConfig } from "../utils/payhere.js";
import { shippingConfig } from "../utils/shipping.js";
import { RETURN_REASONS } from "../models/Ticket.js";
import { openReturn, rejectReturnTicket } from "./supportController.js";
import { sanitizeText } from "../utils/xssSanitizer.js";
import { notifyOrder, orderEmail } from "../utils/mailer.js";
import { fail } from "../utils/http.js";
import { monthsLater } from "../utils/serials.js";
import { queueEmail, queueEmailSafely } from "../utils/emailQueue.js";
import { calculateFinancials, netTotal, paidOrderFilter, paidOrderExpression, cents } from "../utils/orderFinancials.js";

const returnRequestOf = (order) => order.returnRequest;
const deliveredAt = (order) => new Date(order.statusHistory?.findLast((entry) => entry.status === "delivered")?.at || order.updatedAt).getTime();

function adminOrder(order) {
  return { ...order.toObject(), nextStatuses: allowedTransitions(order) };
}

// Customers never receive staff identities, audit notes or checkout internals.
function customerOrder(order) {
  const { location, items, idempotencyKey, idempotencyScope, requestFingerprint, paymentAudit, cancelledBy, tillSession, attribution, statusHistory, bankTransfer, __v, ...rest } = order.toObject();
  return {
    ...rest,
    items: items.map(({ locations, ...item }) => ({ ...item, ...(item.warrantyMonths && ["delivered", "COMPLETED", "fulfilled"].includes(order.status) ? { warrantyUntil: monthsLater(new Date(deliveredAt(order)), item.warrantyMonths) } : {}) })),
    statusHistory: (statusHistory || []).map(({ status, at }) => ({ status, at })),
    ...(bankTransfer ? { bankTransfer: { ...bankTransfer, audit: undefined } } : {}),
    canReturn: order.status === "delivered" && !returnRequestOf(order) && Date.now() - deliveredAt(order) < returnWindowDays() * 86400000,
    canCancel: order.status === "pending" && order.paymentStatus !== "Paid",
  };
}

export async function quoteOrder(req, res) {
  try {
    const items = [];
    const products = [];
    for (const item of normalizeItems(req.body.items)) {
      const product = await Product.findOne({ productId: item.productId });
      const line = resolveLine(product, item);
      products.push({ price: line.price, quantity: item.quantity, shippingOptions: product.shippingOptions });
      items.push({ ...item, name: product.name, variantName: line.variantName, unitPrice: line.price });
    }
    if (typeof req.body.district !== "string" || req.body.district.length > 100) return res.status(400).json({ message: "A delivery district is required." });
    const subtotalCents = products.reduce((sum, product) => sum + cents(Number(product.price), "Product price", 409) * product.quantity, 0);
    let coupon = null;
    let couponError;
    try {
      coupon = await resolveCoupon(normalizeCouponCode(req.body.couponCode), subtotalCents, { emails: [req.user?.email?.toLowerCase()] });
    } catch (error) {
      if (error.statusCode !== 400) throw error;
      couponError = error.message; // An unusable coupon must not block the rest of the quote.
    }
    return res.json({ ...calculateFinancials(products, { shipping: await shippingConfig(), district: req.body.district, couponCents: coupon?.discountCents || 0 }), couponCode: coupon?.code || null, couponError, items });
  } catch (error) { return res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Unable to calculate order quote." }); }
}

// ======================================
// CHECKOUT ORDER (SECURE, ATOMIC, IDEMPOTENT)
// (CAMX-002, CAMX-003, CAMX-004)
// ======================================
export async function checkoutOrder(req, res) {
  const isPOS = req.checkoutChannel === "pos";
  const paymentMethod = req.body.paymentMethod === undefined ? (isPOS ? "CASH" : "COD") : req.body.paymentMethod;
  const allowedMethods = isPOS ? ["CASH", "CARD"] : ["COD", "BANK_TRANSFER", ...(payhereConfig() ? ["CARD"] : [])];
  if (!allowedMethods.includes(paymentMethod)) return res.status(400).json({ success: false, message: "Unsupported payment method. Allowed methods: " + allowedMethods.join(", ") + "." });
  let bankTransfer;
  if (paymentMethod === "BANK_TRANSFER") {
    const bankAccount = getBankAccount();
    if (!bankAccount) return res.status(503).json({ success: false, message: "Bank transfer is currently unavailable." });
    const details = parseTransferDetails(req.body.paymentDetails);
    if (!details) return res.status(400).json({ success: false, message: "A valid transfer reference, date and positive amount (up to two decimals) are required." });
    bankTransfer = { ...details, bankAccount };
  }
  try {
    const checkout = prepareCheckout(req, paymentMethod, bankTransfer);
    const { order, replayed } = await createOrderTransaction(checkout);
    logger.info("Checkout completed", { orderId: order.orderId, replayed });
    return res.status(replayed ? 200 : 201).json({ success: true, message: replayed ? "Order already processed (idempotent response)." : "Order completed successfully.", order: isPOS ? adminOrder(order) : customerOrder(order) });
  } catch (error) {
    logger.error("Checkout transaction failed", error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Error completing order. Retry with the same checkout key." });
  }
}

// ======================================
// GET ORDERS (CAMX-013, CAMX-025)
// ======================================
function adminOrderFilter(query) {
  const filter = {};
  if (typeof query.status === "string" && query.status) filter.status = query.status;
  const search = typeof query.q === "string" ? query.q.trim().slice(0, 100) : "";
  if (search) {
    const pattern = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = ["orderId", "name", "customerName", "email", "phone", "customerPhone"].map((field) => ({ [field]: pattern }));
  }
  return filter;
}

export async function getOrders(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req, 20, 100);

    const staff = can(req, "orders.read") && req.query.mine !== "true";
    const filter = staff ? adminOrderFilter(req.query) : { userEmail: req.user.email.toLowerCase() };
    const orders = (await Order.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit)).map(staff ? adminOrder : customerOrder);
    if (req.query.paginated === "true") {
      const total = await Order.countDocuments(filter);
      return res.json({ orders, page, limit, total, totalPages: Math.ceil(total / limit) });
    }
    return res.status(200).json(orders);
  } catch (error) {
    logger.error("GET ORDERS ERROR", error);
    return res.status(500).json({ success: false, message: "Error fetching orders." });
  }
}

// ======================================
// GET ORDER BY ID (CAMX-008, CAMX-013)
// ======================================
export async function getOrderById(req, res) {
  try {
    const { orderId } = req.params;
    const order = await Order.findOne({ orderId });

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    // Allow Admin OR the user who owns the order
    const isOwner = req.user && req.user.email && order.userEmail && req.user.email.toLowerCase() === order.userEmail.toLowerCase();

    const staff = can(req, "orders.read");
    if (!staff && !isOwner) {
      return res.status(403).json({ success: false, message: "Forbidden: Access denied to this order" });
    }

    return res.status(200).json(staff ? adminOrder(order) : customerOrder(order));
  } catch (error) {
    logger.error("GET ORDER ERROR", error);
    return res.status(500).json({ success: false, message: "Error fetching order." });
  }
}

// ======================================
// SALES ANALYTICS (ADMIN ONLY) (CAMX-009)
// ======================================
export async function getSalesAnalytics(req, res) {
  try {
    const stats = await Order.aggregate([
      {
        $group: {
          _id: null,
          totalOrders: { $sum: 1 },
          totalRevenue: { $sum: { $cond: [paidOrderExpression, netTotal, 0] } },
          totalProductsSold: { $sum: { $cond: [paidOrderExpression, { $sum: "$items.quantity" }, 0] } },
        },
      },
    ]);

    const result = stats[0] || { totalOrders: 0, totalRevenue: 0, totalProductsSold: 0 };
    return res.status(200).json({
      totalOrders: result.totalOrders,
      totalRevenue: result.totalRevenue,
      totalProductsSold: result.totalProductsSold,
    });
  } catch (error) {
    logger.error("ANALYTICS ERROR", error);
    return res.status(500).json({ success: false, message: "Error fetching analytics." });
  }
}

// ======================================
// DOWNLOAD CSV (CAMX-022)
// ======================================
export async function downloadOrdersCsv(req, res) {
  try {
    const orders = await Order.find().sort({ createdAt: -1 }).limit(1000);

    const headers = ["Order ID", "Created At", "Status", "Payment Method", "Total (LKR)", "Items"];
    const rows = orders.map((order) => {
      const itemDescriptions = order.items.map((item) => `${item.name}${item.variantName ? ` (${item.variantName})` : ""} x${item.quantity}`).join("; ");
      return [order.orderId, order.createdAt ? order.createdAt.toISOString() : "", order.status, order.paymentMethod, order.total, itemDescriptions];
    });

    const csvData = generateCsv(headers, rows);

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=camx-orders.csv");
    return res.status(200).send(csvData);
  } catch (error) {
    logger.error("CSV EXPORT ERROR", error);
    return res.status(500).json({ success: false, message: "Error exporting orders." });
  }
}

// ======================================
// UPDATE ORDER STATUS (ADMIN ONLY) (CAMX-014)
// ======================================
export async function updateOrderStatus(req, res) {
  const { orderId } = req.params;
  const { status, note = "", courier = "", trackingNumber = "", restock = false } = req.body;
  if (!TARGET_STATUSES.includes(status)) return res.status(400).json({ success: false, message: `Invalid order status. Allowed values: ${TARGET_STATUSES.join(", ")}` });
  if ([note, courier].some((value) => typeof value !== "string" || value.length > 500) || typeof trackingNumber !== "string" || trackingNumber.length > 100 || courier.length > 100) {
    return res.status(400).json({ success: false, message: "Invalid status details." });
  }

  try {
    let order;
    if (status === "cancelled") order = await cancelOrderTransaction(orderId, req.user.email);
    else if (status === "returned") order = await returnOrderTransaction(orderId, req.user.email, { note: note.trim(), restock: restock === true });
    else order = await advanceOrder(orderId, status, req.user.email, { note: note.trim(), courier: courier.trim(), trackingNumber: trackingNumber.trim() });
    logger.info("Order status updated", { orderId, status });
    return res.json({ success: true, message: `Order marked as ${status}.`, order: adminOrder(order) });
  } catch (error) {
    logger.error("UPDATE ORDER STATUS ERROR", error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Error updating order status." });
  }
}

// A signed-in customer cancels their own order while it is still pending.
export async function cancelOwnOrder(req, res) {
  try {
    const order = await cancelOrderTransaction(req.params.orderId, req.user.email, { userEmail: req.user.email.toLowerCase() });
    return res.json({ success: true, message: "Order cancelled.", order: customerOrder(order) });
  } catch (error) {
    logger.error("CUSTOMER CANCEL ERROR", error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Error cancelling order." });
  }
}

// The chosen items, or undefined when the whole order comes back.
function returnedItems(order, value) {
  if (value === undefined) return undefined;
  const lines = Array.isArray(value) ? value.slice(0, 50).map((line) => ({ line, item: order.items.find((entry) => entry.productId === line?.productId && (entry.variantSku || "") === (line.variantSku || "")) })) : [];
  if (!lines.length || new Set(lines.map(({ item }) => item)).size !== lines.length || lines.some(({ line, item }) => !item || !Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > item.quantity - (item.restockedQuantity || 0))) throw fail(400, "Choose what you are returning.");
  if (lines.length === order.items.length && lines.every(({ line, item }) => line.quantity === item.quantity)) return undefined;
  return lines.map(({ line, item }) => ({ productId: item.productId, variantSku: item.variantSku || "", name: [item.name, item.variantName].filter(Boolean).join(", "), quantity: line.quantity }));
}
export async function requestReturn(req, res) {
  const { reason } = req.body;
  if (typeof reason !== "string" || reason.trim().length < 5 || reason.length > 500) return res.status(400).json({ success: false, message: "Tell us why you are returning this order (5-500 characters)." });
  try {
    const current = await Order.findOne({ orderId: req.params.orderId, userEmail: req.user.email.toLowerCase() });
    if (!current) return res.status(404).json({ success: false, message: "Order not found." });
    if (!customerOrder(current).canReturn) return res.status(409).json({ success: false, message: "This order cannot be returned online. Please contact us." });
    const items = returnedItems(current, req.body.items);
    let order;
    await mongoose.connection.transaction(async (session) => {
      order = await Order.findOneAndUpdate({ _id: current._id, status: "delivered", returnRequest: { $exists: false } }, { $set: { returnRequest: { reason: reason.trim(), ...(items && { items }), status: "Requested", requestedAt: new Date() } } }, { returnDocument: "after", runValidators: true, session });
      if (order) await openReturn(order, RETURN_REASONS.includes(req.body.category) ? req.body.category : "other", sanitizeText(reason), req.user, session, items);
    });
    if (!order) return res.status(409).json({ success: false, message: "A return was already requested." });
    return res.json({ success: true, order: customerOrder(order) });
  } catch (error) { if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message }); logger.error("RETURN REQUEST ERROR", error); return res.status(500).json({ success: false, message: "Unable to request a return." }); }
}

export async function rejectReturn(req, res) {
  try {
    const order = await Order.findOneAndUpdate({ orderId: req.params.orderId, status: "delivered", "returnRequest.status": "Requested" }, { $set: { "returnRequest.status": "Rejected", "returnRequest.resolvedAt": new Date() } }, { returnDocument: "after" });
    if (order) { await rejectReturnTicket(order.orderId, req.user.email); await queueEmailSafely(orderEmail(order, "return_rejected")); }
    return order ? res.json({ success: true, order: adminOrder(order) }) : res.status(409).json({ success: false, message: "There is no open return request for this order." });
  } catch (error) { logger.error("REJECT RETURN ERROR", error); return res.status(500).json({ success: false, message: "Unable to update the return." }); }
}

// Guest tracking: needs both the unguessable order ID and the checkout email, and returns no address.
export async function trackOrder(req, res) {
  const { orderId, email } = req.body;
  if (typeof orderId !== "string" || typeof email !== "string") return res.status(400).json({ success: false, message: "Enter your order ID and email." });
  try {
    const order = await Order.findOne({ orderId: orderId.trim(), email: email.trim().toLowerCase() });
    if (!order) return res.status(404).json({ success: false, message: "No order matches that ID and email." });
    const { orderId: id, status, paymentStatus, paymentMethod, courier, trackingNumber, createdAt, items, subtotal, shipping, discountGiven, total, statusHistory } = customerOrder(order);
    return res.json({ success: true, order: { orderId: id, status, paymentStatus, paymentMethod, courier, trackingNumber, createdAt, items, subtotal, shipping, discountGiven, total, statusHistory } });
  } catch (error) {
    logger.error("TRACK ORDER ERROR", error);
    return res.status(500).json({ success: false, message: "Unable to look up this order." });
  }
}

export function getBankTransferConfig(req, res) {
  const account = getBankAccount();
  res.json({ enabled: Boolean(account), account });
}

export async function verifyBankTransfer(req, res) {
  const { decision, reason, verifiedAmount } = req.body;
  if (!["Approved", "Rejected"].includes(decision) || typeof reason !== "string" || reason.trim().length < 3 || reason.length > 500) {
    return res.status(400).json({ success: false, message: "Choose Approved or Rejected and provide a verification note (3–500 characters)." });
  }
  if (decision === "Approved" && (typeof verifiedAmount !== "number" || !Number.isFinite(verifiedAmount) || verifiedAmount <= 0 || !Number.isSafeInteger(Math.round(verifiedAmount * 100)) || Math.abs(verifiedAmount * 100 - Math.round(verifiedAmount * 100)) > 0.00001)) {
    return res.status(400).json({ success: false, message: "Enter the amount independently confirmed on the bank statement." });
  }
  try {
    const filter = { orderId: req.params.orderId, paymentMethod: "BANK_TRANSFER", paymentStatus: "Pending", status: "pending", "bankTransfer.verificationStatus": "Pending" };
    if (decision === "Approved") {
      filter.total = verifiedAmount;
      filter["bankTransfer.transferredAmount"] = verifiedAmount;
    }
    let order;
    await mongoose.connection.transaction(async (session) => {
      order = await Order.findOneAndUpdate(filter, {
      $set: { paymentStatus: decision === "Approved" ? "Paid" : "Failed", "bankTransfer.verificationStatus": decision, ...(decision === "Approved" ? { status: "paid", paidAt: new Date() } : {}) },
      $push: { ...(decision === "Approved" ? { statusHistory: { status: "paid", actorEmail: req.user.email, at: new Date() } } : {}), "bankTransfer.audit": { actorEmail: req.user.email, action: decision, reason: reason.trim(), ...(decision === "Approved" ? { verifiedAmount } : {}), at: new Date() } },
      }, { returnDocument: "after", runValidators: true, session });
      if (order && decision === "Approved") await recordPayment(order, "bank_transfer", { session, actorEmail: req.user.email, providerRef: order.bankTransfer.transferReference, note: reason.trim() });
      if (order) await queueEmail({ ...orderEmail(order, decision === "Approved" ? "order_paid" : "order_bank_rejected"), session });
    });
    if (!order) return res.status(409).json({ success: false, message: "Order cannot be verified: check the amount, current payment status and cancellation state. Refresh the order." });
    logger.security("Bank transfer verified", { orderId: order.orderId, actorEmail: req.user.email, decision });
    return res.json({ success: true, order: adminOrder(order) });
  } catch (error) {
    logger.error("Bank transfer verification failed", error);
    return res.status(500).json({ success: false, message: "Unable to verify bank transfer." });
  }
}

// ======================================
// DASHBOARD STATS (ADMIN ONLY)
// ======================================
export async function getDashboardStats(req, res) {
  try {
    const totalOrders = await Order.countDocuments();
    const revenueData = await Order.aggregate([{ $match: paidOrderFilter }, { $group: { _id: null, total: { $sum: netTotal } } }]);
    const totalProducts = await Product.countDocuments();
    const totalCustomers = await User.countDocuments({ role: { $in: ["user", "customer"] } });

    const topSelling = await Order.aggregate([
      { $match: paidOrderFilter },
      { $unwind: "$items" },
      {
        $group: {
          _id: "$items.productId",
          totalSold: { $sum: "$items.quantity" },
          name: { $first: "$items.name" },
          price: { $first: "$items.unitPrice" },
        },
      },
      { $sort: { totalSold: -1 } },
      { $limit: 1 },
    ]);

    return res.status(200).json({
      totalOrders,
      totalRevenue: revenueData[0]?.total || 0,
      totalProducts,
      totalCustomers,
      topProduct: topSelling[0] || null,
    });
  } catch (error) {
    logger.error("DASHBOARD STATS ERROR", error);
    return res.status(500).json({ success: false, message: "Error fetching stats" });
  }
}

// ======================================
// COMPREHENSIVE ANALYTICS (ADMIN ONLY) (CAMX-009)
// ======================================
export async function getComprehensiveAnalytics(req, res) {
  try {
    const now = new Date();
    const localDay = new Date(now.getTime() + 19800000).toISOString().slice(0, 10);
    const today = new Date(localDay + "T00:00:00+05:30");
    const tomorrow = new Date(today.getTime() + 86400000);
    const ordersStats = await Order.aggregate([
      {
        $facet: {
          overall: [
            {
              $group: {
                _id: null,
                totalOrders: { $sum: 1 },
                totalRevenue: { $sum: { $cond: [paidOrderExpression, netTotal, 0] } },
                totalProductsSold: { $sum: { $cond: [paidOrderExpression, { $sum: "$items.quantity" }, 0] } },
              },
            },
          ],
          daily: [
            { $match: { createdAt: { $gte: today, $lt: tomorrow } } },
            {
              $group: {
                _id: null,
                dailyOrders: { $sum: 1 },
                dailyRevenue: { $sum: { $cond: [paidOrderExpression, netTotal, 0] } },
                dailyProductsSold: { $sum: { $sum: "$items.quantity" } },
              },
            },
          ],
        },
      },
    ]);

    const bestSellers = await Order.aggregate([
      { $match: paidOrderFilter },
      { $unwind: "$items" },
      {
        $group: {
          _id: "$items.productId",
          name: { $first: "$items.name" },
          totalSold: { $sum: "$items.quantity" },
          revenue: {
            $sum: { $multiply: ["$items.unitPrice", "$items.quantity", { $cond: [{ $gt: ["$subtotal", 0] }, { $divide: [{ $subtract: ["$subtotal", { $ifNull: ["$discountGiven", 0] }] }, "$subtotal"] }, 0] }] },
          },
        },
      },
      { $sort: { totalSold: -1 } },
      { $limit: 5 },
      {
        $project: {
          _id: 0,
          productId: "$_id",
          name: 1,
          totalSold: 1,
          revenue: 1,
        },
      },
    ]);

    const overall = ordersStats[0]?.overall[0] || {
      totalOrders: 0,
      totalRevenue: 0,
      totalProductsSold: 0,
    };
    const daily = ordersStats[0]?.daily[0] || {
      dailyOrders: 0,
      dailyRevenue: 0,
      dailyProductsSold: 0,
    };

    const paidDaily = await Order.aggregate([{ $match: paidOrderFilter }, { $set: { settledAt: { $ifNull: ["$paidAt", "$createdAt"] } } }, { $match: { settledAt: { $gte: today, $lt: tomorrow } } }, { $group: { _id: null, revenue: { $sum: netTotal } } }]);
    daily.dailyRevenue = paidDaily[0]?.revenue || 0;
    const firstMonth = new Date(Date.UTC(Number(localDay.slice(0, 4)), Number(localDay.slice(5, 7)) - 6, 1) - 19800000);
    const monthly = await Order.aggregate([{ $match: paidOrderFilter }, { $set: { settledAt: { $ifNull: ["$paidAt", "$createdAt"] } } }, { $match: { settledAt: { $gte: firstMonth } } }, { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$settledAt", timezone: "Asia/Colombo" } }, revenue: { $sum: netTotal } } }]);
    const growthData = Array.from({ length: 6 }, (_, index) => {
      const month = new Date(Date.UTC(Number(localDay.slice(0, 4)), Number(localDay.slice(5, 7)) - 6 + index, 1)).toISOString().slice(0, 7);
      return { month, revenue: monthly.find(row => row._id === month)?.revenue || 0 };
    });
    const totalProducts = await Product.countDocuments();
    const totalCustomers = await User.countDocuments({ role: { $in: ["user", "customer"] } });
    const lowStock = await Product.find({ stock: { $lte: 5 } }).sort({ stock: 1, name: 1 }).limit(10).select("productId name stock images");
    const statusCounts = Object.fromEntries((await Order.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }])).map((row) => [row._id, row.count]));
    const sources = await Order.aggregate([{ $match: { "attribution.source": { $exists: true }, status: { $ne: "cancelled" } } }, { $group: { _id: { source: "$attribution.source", medium: "$attribution.medium", campaign: "$attribution.campaign" }, orders: { $sum: 1 }, total: { $sum: "$total" } } }, { $sort: { total: -1 } }, { $limit: 20 }, { $project: { _id: 0, source: "$_id.source", medium: "$_id.medium", campaign: "$_id.campaign", orders: 1, total: 1 } }]);
    return res.status(200).json({ overall, daily, bestSellers, growthData, totalProducts, totalCustomers, lowStock, statusCounts, sources });
  } catch (error) {
    logger.error("COMPREHENSIVE ANALYTICS ERROR", error);
    return res.status(500).json({ success: false, message: "Error fetching analytics" });
  }
}

export async function collectPayment(req, res) {
  try {
    const { verifiedAmount, reason } = req.body;
    cents(verifiedAmount, "Collected amount");
    if (verifiedAmount <= 0 || typeof reason !== "string" || reason.trim().length < 3 || reason.length > 500) return res.status(400).json({ message: "Enter collected cash and a note (3–500 characters)." });
    let order;
    await mongoose.connection.transaction(async (session) => {
      order = await Order.findOneAndUpdate({ orderId: req.params.orderId, paymentMethod: "COD", paymentStatus: "Pending", status: { $in: ["pending", "paid", "confirmed", "processing", "packed", "shipped", "delivered", "fulfilled"] }, stockRestored: { $ne: true }, total: verifiedAmount }, { $set: { paymentStatus: "Paid", paidAt: new Date() }, $push: { paymentAudit: { actorEmail: req.user.email, reason: reason.trim(), verifiedAmount, at: new Date() } } }, { returnDocument: "after", runValidators: true, session });
      if (order) await recordPayment(order, "cod", { session, actorEmail: req.user.email, note: reason.trim() });
    });
    if (!order) return res.status(409).json({ message: "Check collected amount and current order/payment status. Refresh the order." });
    return res.json({ success: true, order: adminOrder(order) });
  } catch (error) { return res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Unable to record collected payment." }); }
}
