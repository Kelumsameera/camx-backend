import crypto from "node:crypto";
import mongoose from "mongoose";
import Order from "../models/Order.js";
import PaymentTransaction from "../models/PaymentTransaction.js";
import Refund from "../models/Refund.js";
import { parsePagination } from "../middleware/validate.js";
import { providerFor } from "../payments/index.js";
import { queueEmail } from "../utils/emailQueue.js";
import { orderEmail } from "../utils/mailer.js";
import { cents } from "../utils/orderFinancials.js";
import { OrderError, restockItems } from "../utils/orderTransactions.js";
import { reconcileOrder } from "../utils/settlement.js";
import { sanitizeText } from "../utils/xssSanitizer.js";
import logger from "../utils/logger.js";

const guard = (work) => async (req, res) => {
  try { return await work(req, res); }
  catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    logger.error("Payment administration failed", error);
    return res.status(500).json({ success: false, message: "Unable to complete this request." });
  }
};
const audit = (req, action, note = "") => ({ action, actorEmail: req.user.email, note, at: new Date() });
const gateway = () => providerFor("payhere");
const noteOf = (value, min = 3) => { if (typeof value !== "string" || value.trim().length < min || value.length > 500) throw new OrderError(400, "Add a note of 3 to 500 characters."); return sanitizeText(value); };

export const orderPayments = guard(async (req, res) => {
  const { orderId } = req.params;
  const [transactions, refunds, order] = await Promise.all([PaymentTransaction.find({ orderId }).sort({ createdAt: 1 }), Refund.find({ orderId }).sort({ createdAt: -1 }), Order.findOne({ orderId }).select("total refundReserved refundedAmount paymentStatus paymentMethod payhere items")]);
  if (!order) throw new OrderError(404, "Order not found.");
  const refundable = order.paymentStatus === "Paid" ? (cents(order.total) - cents(order.refundReserved || 0)) / 100 : 0;
  return res.json({ transactions, refunds, refundable, refundedAmount: order.refundedAmount || 0, gatewayRefunds: Boolean(order.payhere?.paymentId) && gateway().canRefund(), canReconcile: order.paymentMethod === "CARD" && gateway().canSearch() });
});

const pages = (Model, filterOf) => guard(async (req, res) => {
  const { page, limit, skip } = parsePagination(req, 50, 100);
  const filter = filterOf(req.query);
  const [entries, total] = await Promise.all([Model.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit), Model.countDocuments(filter)]);
  return res.json({ entries, page, total, totalPages: Math.ceil(total / limit) });
});
const pick = (query, field, allowed) => (allowed.includes(query[field]) ? { [field]: query[field] } : {});
export const listTransactions = pages(PaymentTransaction, (query) => ({ ...pick(query, "status", ["completed", "pending", "failed", "cancelled", "unexpected"]), ...pick(query, "kind", ["payment", "refund", "chargeback", "notice"]), ...(typeof query.orderId === "string" && query.orderId ? { orderId: query.orderId } : {}) }));
export const listRefunds = pages(Refund, (query) => pick(query, "status", ["requested", "approved", "processing", "completed", "failed", "rejected"]));

export const reconcile = guard(async (req, res) => {
  let found;
  try { found = await reconcileOrder(req.params.orderId); }
  catch (error) { logger.error("Payment lookup failed", new Error(error.message)); throw new OrderError(502, "PayHere could not be reached. Try again later."); }
  if (!found) throw new OrderError(503, "Payment lookup needs PayHere API keys (PAYHERE_APP_ID and PAYHERE_APP_SECRET).");
  return res.json({ success: true, found, message: found.length ? `PayHere reports: ${found.map((row) => `${row.paymentId} ${row.state}`).join(", ")}` : "PayHere has no payment for this order." });
});

// Reserves the money first, so several requests together can never exceed what was paid.
export const requestRefund = guard(async (req, res) => {
  const { orderId } = req.params;
  const reason = noteOf(req.body.reason);
  const { method, transactionId, items = [] } = req.body;
  if (!["gateway", "bank", "cash", "other"].includes(method)) throw new OrderError(400, "Choose how the money is returned.");
  if (method === "gateway" && !gateway().canRefund()) throw new OrderError(503, "Automatic PayHere refunds are not configured. Refund in the PayHere portal and record it as “other”.");
  if (!Array.isArray(items) || items.length > 50 || !items.every((item) => item && typeof item.productId === "string" && Number.isSafeInteger(item.quantity) && item.quantity > 0)) throw new OrderError(400, "Check the returned items.");
  let refund;
  await mongoose.connection.transaction(async (session) => {
    const base = { refundId: `REF-${crypto.randomUUID()}`, orderId, reason, method, requestedBy: req.user.email, audit: [audit(req, "requested", reason)] };
    if (transactionId) {
      if (!mongoose.isValidObjectId(transactionId)) throw new OrderError(400, "Unknown payment.");
      const payment = await PaymentTransaction.findOneAndUpdate({ _id: transactionId, orderId, status: "unexpected", refundId: null }, { $set: { refundId: base.refundId } }, { session });
      if (!payment) throw new OrderError(409, "This payment is already being refunded.");
      [refund] = await Refund.create([{ ...base, amount: payment.amount, transactionId: payment._id }], { session });
      return;
    }
    cents(req.body.amount, "Refund amount");
    if (req.body.amount <= 0) throw new OrderError(400, "Enter the refund amount.");
    const order = await Order.findOne({ orderId }).session(session);
    if (!order) throw new OrderError(404, "Order not found.");
    if (order.paymentStatus !== "Paid") throw new OrderError(409, "Only paid orders can be refunded.");
    if (method === "gateway" && !order.payhere?.paymentId) throw new OrderError(409, "This order was not paid by card.");
    const reserved = cents(order.refundReserved || 0) + cents(req.body.amount);
    if (reserved > cents(order.total)) throw new OrderError(409, `Only LKR ${((cents(order.total) - cents(order.refundReserved || 0)) / 100).toFixed(2)} can still be refunded.`);
    const lines = items.map((item) => ({ productId: item.productId, variantSku: item.variantSku || "", quantity: item.quantity, restock: item.restock === true }));
    for (const entry of lines) { const bought = order.items.find((item) => item.productId === entry.productId && (item.variantSku || "") === entry.variantSku); if (!bought || entry.quantity > bought.quantity - (bought.restockedQuantity || 0)) throw new OrderError(400, "A returned quantity is higher than what was bought."); }
    order.refundReserved = reserved / 100;
    await order.save({ session });
    [refund] = await Refund.create([{ ...base, amount: req.body.amount, items: lines }], { session });
  });
  logger.info("Refund requested", { orderId, refundId: refund.refundId });
  return res.status(201).json(refund);
});

const releaseReserve = async (refund, session) => {
  if (refund.transactionId) await PaymentTransaction.updateOne({ _id: refund.transactionId, refundId: refund.refundId }, { $set: { refundId: null } }, { session });
  else await Order.updateOne({ orderId: refund.orderId }, [{ $set: { refundReserved: { $round: [{ $max: [0, { $subtract: ["$refundReserved", refund.amount] }] }, 2] } } }], { session, updatePipeline: true });
};
async function close(req, filter, status, note, problem = "") {
  let refund;
  await mongoose.connection.transaction(async (session) => {
    refund = await Refund.findOneAndUpdate(filter, { $set: { status, problem }, $push: { audit: audit(req, status, note) } }, { session, returnDocument: "after" });
    if (!refund) throw new OrderError(409, "This refund was already handled. Refresh the page.");
    await releaseReserve(refund, session);
  });
  return refund;
}

// The money has left: record it, move stock and tell the customer, all together or not at all.
async function complete(req, filter, reference, note = "") {
  let refund;
  await mongoose.connection.transaction(async (session) => {
    refund = await Refund.findOneAndUpdate(filter, { $set: { status: "completed", reference, problem: "", completedAt: new Date() }, $push: { audit: audit(req, "completed", note || reference) } }, { session, returnDocument: "after" });
    if (!refund) throw new OrderError(409, "This refund was already handled. Refresh the page.");
    await PaymentTransaction.create([{ orderId: refund.orderId, provider: refund.method === "gateway" ? "payhere" : "manual", kind: "refund", status: "completed", amount: refund.amount, providerRef: reference, method: refund.method, note: refund.reason, actorEmail: req.user.email, refundId: refund.refundId, eventKey: `refund:${refund.refundId}` }], { session });
    const order = await Order.findOne({ orderId: refund.orderId }).session(session);
    if (!refund.transactionId) {
      order.refundedAmount = (cents(order.refundedAmount || 0) + cents(refund.amount)) / 100;
      await restockItems(order, refund.items.filter((item) => item.restock), session, req.user.email);
      const full = cents(order.refundedAmount) === cents(order.total);
      if (full) { order.status = "refunded"; order.paymentStatus = "Refunded"; order.refundedAt = new Date(); }
      order.statusHistory.push({ status: full ? "refunded" : "partially refunded", actorEmail: req.user.email, note: `LKR ${refund.amount.toFixed(2)}: ${refund.reason}` });
      await order.save({ session });
    }
    await queueEmail({ ...orderEmail(order, "order_refunded", { key: refund.refundId, data: { refundAmount: refund.amount.toLocaleString("en-LK", { minimumFractionDigits: 2 }) } }), session });
  });
  logger.security("Refund completed", { orderId: refund.orderId, refundId: refund.refundId, by: String(req.user._id) });
  return refund;
}

export const approveRefund = guard(async (req, res) => {
  const { refundId } = req.params;
  const waiting = await Refund.findOne({ refundId, status: "requested" });
  if (!waiting) throw new OrderError(409, "This refund was already handled. Refresh the page.");
  if (process.env.REFUND_TWO_PERSON === "true" && waiting.requestedBy === req.user.email) throw new OrderError(403, "Another person must approve this refund.");
  const automatic = waiting.method === "gateway";
  // "processing" is saved before PayHere is called: after a crash the refund is checked by hand, never sent twice.
  const refund = await Refund.findOneAndUpdate({ refundId, status: "requested" }, { $set: { status: automatic ? "processing" : "approved" }, $push: { audit: audit(req, "approved") } }, { returnDocument: "after" });
  if (!refund) throw new OrderError(409, "This refund was already handled. Refresh the page.");
  if (!automatic) return res.json({ refund, message: "Approved. Return the money, then record the reference." });
  const [order, payment] = await Promise.all([Order.findOne({ orderId: refund.orderId }), refund.transactionId ? PaymentTransaction.findById(refund.transactionId) : null]);
  const paymentId = payment?.providerRef || order.payhere?.paymentId;
  const result = await gateway().refund({ paymentId, amount: refund.amount, full: cents(refund.amount) === cents(order.total), reason: refund.reason });
  if (result.ok) return res.json({ refund: await complete(req, { refundId, status: "processing" }, result.reference), message: "Refunded through PayHere." });
  if (result.certain) return res.status(502).json({ refund: await close(req, { refundId, status: "processing" }, "failed", "PayHere refused", result.message), message: `PayHere refused the refund: ${result.message}` });
  const unknown = await Refund.findOneAndUpdate({ refundId, status: "processing" }, { $set: { problem: "PayHere did not answer. Check the PayHere portal, then record the result." } }, { returnDocument: "after" });
  return res.status(202).json({ refund: unknown, message: unknown.problem });
});
export const completeRefund = guard(async (req, res) => {
  const { reference } = req.body;
  if (typeof reference !== "string" || reference.trim().length < 3 || reference.length > 120) throw new OrderError(400, "Enter the bank, PayHere or cash receipt reference.");
  return res.json({ refund: await complete(req, { refundId: req.params.refundId, status: { $in: ["approved", "processing"] } }, sanitizeText(reference)), message: "Refund recorded." });
});
export const rejectRefund = guard(async (req, res) => {
  const note = noteOf(req.body.reason);
  const current = await Refund.findOne({ refundId: req.params.refundId });
  const status = current?.status === "processing" ? "failed" : "rejected";
  return res.json({ refund: await close(req, { refundId: req.params.refundId, status: { $in: ["requested", "approved", "processing"] } }, status, note), message: "Refund closed. No money was recorded as returned." });
});
