import mongoose from "mongoose";
import Order from "../models/Order.js";
import PaymentTransaction from "../models/PaymentTransaction.js";
import { providerFor } from "../payments/index.js";
import { alertAddress, notifyOrder } from "./mailer.js";
import { queueEmail } from "./emailQueue.js";
import { reserveAgain, releaseUnpaidOrder } from "./orderTransactions.js";
import { CURRENCY, formatAmount } from "./payhere.js";
import logger from "./logger.js";

const options = { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } };
const line = (order, event, status, kind = "payment") => ({ orderId: order.orderId, provider: "payhere", kind, status, amount: Number(event.amount), providerRef: event.paymentId, method: event.method, eventKey: `payhere:${event.paymentId || order.orderId}:${event.state}` });

// Applies one verified gateway message. Safe to repeat, and safe when messages arrive late or out of order:
// the unique event line and the order change commit together, so a repeat finds the line and does nothing.
export async function applyGatewayEvent(event) {
  const order = await Order.findOne({ orderId: event.orderId, paymentMethod: "CARD" });
  if (!order) return { status: 404, message: "Unknown order" };
  if (event.currency !== CURRENCY || event.amount !== formatAmount(order.total)) {
    logger.security("Gateway message rejected: amount mismatch", { orderId: order.orderId });
    return { status: 400, message: "Amount mismatch" };
  }
  if (["cancelled", "failed", "pending"].includes(event.state)) {
    const entry = line(order, event, event.state === "pending" ? "pending" : event.state, "notice");
    await PaymentTransaction.updateOne({ eventKey: entry.eventKey }, { $setOnInsert: entry }, { upsert: true });
    if (event.state === "pending") await Order.updateOne({ orderId: order.orderId, paymentStatus: "Pending" }, { $set: { "payhere.statusCode": "0" } });
    // The customer left. After a failed card they may still try another one, so only the timeout frees that stock.
    if (event.state === "cancelled") await releaseUnpaidOrder(order.orderId, "Payment cancelled");
    return { status: 200, message: "OK" };
  }
  if (!["paid", "chargeback"].includes(event.state) || !event.paymentId) return { status: 200, message: "Ignored" };
  try {
    await mongoose.connection.transaction(async (session) => {
      const current = await Order.findOne({ orderId: order.orderId }).session(session);
      if (event.state === "chargeback") {
        await PaymentTransaction.create([line(order, event, "completed", "chargeback")], { session });
        if (current.paymentStatus === "Paid" && current.payhere?.paymentId === event.paymentId) {
          current.paymentStatus = "Chargedback";
          current.paymentAudit.push({ actorEmail: "payhere", reason: "Chargeback", verifiedAmount: order.total, at: new Date() });
          await current.save({ session });
        }
        return;
      }
      const waiting = current.status === "pending" && current.paymentStatus === "Pending";
      // Paid just after the order timed out: take it back if every item is still in stock.
      const revived = !waiting && current.status === "cancelled" && current.cancelledBy === "system" && !current.payhere?.paymentId && await reserveAgain(current, session);
      const accepted = waiting || revived;
      await PaymentTransaction.create([{ ...line(order, event, accepted ? "completed" : "unexpected"), note: accepted ? (revived ? "Paid after the order had timed out" : "") : `Order was ${current.status}; this payment must be refunded` }], { session });
      if (accepted) {
        Object.assign(current, { status: "paid", paymentStatus: "Paid", paidAt: new Date(), payhere: { paymentId: event.paymentId, method: event.method, statusCode: "2" } });
        current.statusHistory.push({ status: "paid", actorEmail: "payhere" });
        await notifyOrder(current, session);
      } else {
        current.paymentAudit.push({ actorEmail: "payhere", reason: `Unexpected payment ${event.paymentId}; refund required`, verifiedAmount: order.total, at: new Date() });
        logger.security("Payment needs a refund", { orderId: order.orderId });
        if (alertAddress()) await queueEmail({ to: alertAddress(), template: "payment_attention", reference: order.orderId, data: { orderId: order.orderId, payment: event.paymentId }, session });
      }
      await current.save({ session });
    }, options);
  } catch (error) { if (error.code !== 11000) throw error; /* The same message was handled already. */ }
  return { status: 200, message: "OK" };
}

// Asks the gateway what really happened, for messages that never arrived. Returns null when it cannot say.
export async function reconcileOrder(orderId) {
  const provider = providerFor("payhere");
  if (!provider.canSearch()) return null;
  const found = await provider.search(orderId);
  for (const row of found) if (["paid", "chargeback"].includes(row.state)) await applyGatewayEvent({ ...row, orderId });
  return found;
}

export const recordPayment = (order, provider, { session, actorEmail, providerRef = "", note = "" }) => PaymentTransaction.create([{ orderId: order.orderId, provider, kind: "payment", status: "completed", amount: order.total, providerRef, note, actorEmail, eventKey: `${provider}:${order.orderId}` }], { session });

const MINUTE = 60000;
// Frees stock held by card orders nobody paid. A payment the gateway calls "pending" gets a day, and when lookups
// are available nothing is released before asking.
export async function settleWaitingCardOrders(maxAgeMinutes = 60) {
  const now = Date.now();
  const waiting = await Order.find({ paymentMethod: "CARD", status: "pending", paymentStatus: "Pending", createdAt: { $lt: new Date(now - maxAgeMinutes * MINUTE) } }).select("orderId createdAt payhere").sort({ createdAt: 1 }).limit(15);
  let released = 0;
  for (const order of waiting) {
    const age = now - order.createdAt.getTime();
    let known = true;
    try { await reconcileOrder(order.orderId); } catch (error) { known = false; logger.error("Payment lookup failed", new Error(error.message), { orderId: order.orderId }); }
    if ((!known || order.payhere?.statusCode === "0") && age < 24 * 60 * MINUTE) continue;
    if (await releaseUnpaidOrder(order.orderId, "Payment not completed in time")) released += 1;
  }
  return released;
}
