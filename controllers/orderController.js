import Order from "../models/Order.js";
import Product from "../models/Product.js";
import User from "../models/User.js";
import { isAdmin } from "../middleware/auth.js";
import logger from "../utils/logger.js";
import { generateCsv } from "../utils/csvSanitizer.js";
import { parsePagination } from "../middleware/validate.js";
import { getBankAccount, parseTransferDetails } from "../utils/bankTransfer.js";
import { prepareCheckout, createOrderTransaction, cancelOrderTransaction, normalizeItems } from "../utils/orderTransactions.js";

import { calculateFinancials, paidOrderFilter, paidOrderExpression, cents } from "../utils/orderFinancials.js";

export async function quoteOrder(req, res) {
  try {
    const items = [];
    const products = [];
    for (const item of normalizeItems(req.body.items)) {
      const product = await Product.findOne({ productId: item.productId });
      if (!product || product.isAvailable === false || product.stock < item.quantity) return res.status(400).json({ message: "Product unavailable or insufficient stock: " + item.productId });
      products.push({ price: product.price, quantity: item.quantity, shippingOptions: product.shippingOptions });
      items.push({ ...item, name: product.name, unitPrice: product.price });
    }
    if (typeof req.body.district !== "string" || req.body.district.length > 100) return res.status(400).json({ message: "A delivery district is required." });
    return res.json({ ...calculateFinancials(products, { district: req.body.district }), items });
  } catch (error) { return res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Unable to calculate order quote." }); }
}

// ======================================
// CHECKOUT ORDER (SECURE, ATOMIC, IDEMPOTENT)
// (CAMX-002, CAMX-003, CAMX-004)
// ======================================
export async function checkoutOrder(req, res) {
  const isPOS = req.checkoutChannel === "pos";
  const paymentMethod = req.body.paymentMethod === undefined ? (isPOS ? "CASH" : "COD") : req.body.paymentMethod;
  const allowedMethods = isPOS ? ["CASH"] : ["COD", "BANK_TRANSFER"];
  if (isPOS && !isAdmin(req)) return res.status(req.user ? 403 : 401).json({ success: false, message: "Admin access is required for POS checkout." });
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
    return res.status(replayed ? 200 : 201).json({ success: true, message: replayed ? "Order already processed (idempotent response)." : "Order completed successfully.", order });
  } catch (error) {
    logger.error("Checkout transaction failed", error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Error completing order. Retry with the same checkout key." });
  }
}

// ======================================
// GET ORDERS (CAMX-013, CAMX-025)
// ======================================
export async function getOrders(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req, 20, 100);

    if (!isAdmin(req) && !req.user) return res.status(401).json({ success: false, message: "Unauthorized" });
    const filter = isAdmin(req) ? {} : { userEmail: req.user.email.toLowerCase() };
    const orders = await Order.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit);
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

    if (!isAdmin(req) && !isOwner) {
      return res.status(403).json({ success: false, message: "Forbidden: Access denied to this order" });
    }

    return res.status(200).json(order);
  } catch (error) {
    logger.error("GET ORDER ERROR", error);
    return res.status(500).json({ success: false, message: "Error fetching order." });
  }
}

// ======================================
// SALES ANALYTICS (ADMIN ONLY) (CAMX-009)
// ======================================
export async function getSalesAnalytics(req, res) {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, message: "Forbidden: Admins only." });
  }

  try {
    const stats = await Order.aggregate([
      {
        $group: {
          _id: null,
          totalOrders: { $sum: 1 },
          totalRevenue: { $sum: { $cond: [paidOrderExpression, "$total", 0] } },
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
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, message: "Forbidden: Admins only." });
  }

  try {
    const orders = await Order.find().sort({ createdAt: -1 }).limit(1000);

    const headers = ["Order ID", "Created At", "Status", "Payment Method", "Total (LKR)", "Items"];
    const rows = orders.map((order) => {
      const itemDescriptions = order.items.map((item) => `${item.name} x${item.quantity}`).join("; ");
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
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, message: "Forbidden: Admins only." });
  }

  const { orderId } = req.params;
  const { status } = req.body;

  const validStatuses = ["pending", "paid", "fulfilled", "cancelled", "COMPLETED"];
  if (!status || !validStatuses.includes(status)) {
    return res.status(400).json({
      success: false,
      message: `Invalid order status. Allowed values: ${validStatuses.join(", ")}`,
    });
  }

  try {
    if (status === "cancelled") {
      const order = await cancelOrderTransaction(orderId, req.user.email);
      return res.json({ success: true, message: "Order cancelled and inventory released.", order });
    }
    const priorStatuses = { pending: ["pending"], paid: ["pending", "paid"], fulfilled: ["pending", "paid", "fulfilled"], COMPLETED: ["pending", "paid", "fulfilled", "COMPLETED"] };
    const filter = { orderId, status: { $in: priorStatuses[status] }, stockRestored: { $ne: true } };
    if (["paid", "fulfilled", "COMPLETED"].includes(status)) {
      filter.$or = [{ paymentMethod: { $nin: ["BANK_TRANSFER", "BankTransfer"] } }, { paymentStatus: "Paid", "bankTransfer.verificationStatus": "Approved" }];
    }
    if (["paid", "COMPLETED"].includes(status)) filter.paymentStatus = "Paid";
    const order = await Order.findOneAndUpdate(filter, { $set: { status } }, { returnDocument: "after" });

    if (!order) {
      return res.status(409).json({ success: false, message: "Order not found, already cancelled, or payment requires verification before this status change." });
    }

    logger.info("Order status updated", { orderId, status });
    return res.status(200).json({ success: true, message: "Order status updated successfully.", order });
  } catch (error) {
    logger.error("UPDATE ORDER STATUS ERROR", error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Error updating order status." });
  }
}

export function getBankTransferConfig(req, res) {
  const account = getBankAccount();
  res.json({ enabled: Boolean(account), account });
}

export async function verifyBankTransfer(req, res) {
  if (!isAdmin(req)) return res.status(req.user ? 403 : 401).json({ success: false, message: "Admin access required." });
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
    const order = await Order.findOneAndUpdate(filter, {
      $set: { paymentStatus: decision === "Approved" ? "Paid" : "Failed", "bankTransfer.verificationStatus": decision, ...(decision === "Approved" ? { status: "paid", paidAt: new Date() } : {}) },
      $push: { "bankTransfer.audit": { actorEmail: req.user.email, action: decision, reason: reason.trim(), ...(decision === "Approved" ? { verifiedAmount } : {}), at: new Date() } },
    }, { returnDocument: "after", runValidators: true });
    if (!order) return res.status(409).json({ success: false, message: "Order cannot be verified: check the amount, current payment status and cancellation state. Refresh the order." });
    logger.security("Bank transfer verified", { orderId: order.orderId, actorEmail: req.user.email, decision });
    return res.json({ success: true, order });
  } catch (error) {
    logger.error("Bank transfer verification failed", error);
    return res.status(500).json({ success: false, message: "Unable to verify bank transfer." });
  }
}

// ======================================
// DASHBOARD STATS (ADMIN ONLY)
// ======================================
export async function getDashboardStats(req, res) {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, message: "Forbidden: Admins only" });
  }

  try {
    const totalOrders = await Order.countDocuments();
    const revenueData = await Order.aggregate([{ $match: paidOrderFilter }, { $group: { _id: null, total: { $sum: "$total" } } }]);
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
  // REQUIRE ADMIN AUTH (CAMX-009)
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, message: "Forbidden: Admins only." });
  }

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
                totalRevenue: { $sum: { $cond: [paidOrderExpression, "$total", 0] } },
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
                dailyRevenue: { $sum: { $cond: [paidOrderExpression, "$total", 0] } },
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

    const paidDaily = await Order.aggregate([{ $match: paidOrderFilter }, { $set: { settledAt: { $ifNull: ["$paidAt", "$createdAt"] } } }, { $match: { settledAt: { $gte: today, $lt: tomorrow } } }, { $group: { _id: null, revenue: { $sum: "$total" } } }]);
    daily.dailyRevenue = paidDaily[0]?.revenue || 0;
    const firstMonth = new Date(Date.UTC(Number(localDay.slice(0, 4)), Number(localDay.slice(5, 7)) - 6, 1) - 19800000);
    const monthly = await Order.aggregate([{ $match: paidOrderFilter }, { $set: { settledAt: { $ifNull: ["$paidAt", "$createdAt"] } } }, { $match: { settledAt: { $gte: firstMonth } } }, { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$settledAt", timezone: "Asia/Colombo" } }, revenue: { $sum: "$total" } } }]);
    const growthData = Array.from({ length: 6 }, (_, index) => {
      const month = new Date(Date.UTC(Number(localDay.slice(0, 4)), Number(localDay.slice(5, 7)) - 6 + index, 1)).toISOString().slice(0, 7);
      return { month, revenue: monthly.find(row => row._id === month)?.revenue || 0 };
    });
    const totalProducts = await Product.countDocuments();
    const totalCustomers = await User.countDocuments({ role: { $in: ["user", "customer"] } });
    return res.status(200).json({ overall, daily, bestSellers, growthData, totalProducts, totalCustomers });
  } catch (error) {
    logger.error("COMPREHENSIVE ANALYTICS ERROR", error);
    return res.status(500).json({ success: false, message: "Error fetching analytics" });
  }
}

export async function collectPayment(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ message: "Admin access required." });
  try {
    const { verifiedAmount, reason } = req.body;
    cents(verifiedAmount, "Collected amount");
    if (verifiedAmount <= 0 || typeof reason !== "string" || reason.trim().length < 3 || reason.length > 500) return res.status(400).json({ message: "Enter collected cash and a note (3–500 characters)." });
    const order = await Order.findOneAndUpdate({ orderId: req.params.orderId, paymentMethod: "COD", paymentStatus: "Pending", status: { $in: ["pending", "paid", "fulfilled"] }, stockRestored: { $ne: true }, total: verifiedAmount }, { $set: { paymentStatus: "Paid", paidAt: new Date() }, $push: { paymentAudit: { actorEmail: req.user.email, reason: reason.trim(), verifiedAmount, at: new Date() } } }, { returnDocument: "after", runValidators: true });
    if (!order) return res.status(409).json({ message: "Check collected amount and current order/payment status. Refresh the order." });
    return res.json({ success: true, order });
  } catch (error) { return res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Unable to record collected payment." }); }
}
