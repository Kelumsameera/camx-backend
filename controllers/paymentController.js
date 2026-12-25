import Order from "../models/Order.js";
import logger from "../utils/logger.js";
import { notifyOrder } from "../utils/mailer.js";
import { releaseUnpaidOrder } from "../utils/orderTransactions.js";
import { CURRENCY, formatAmount, payhereConfig, paymentHash, validSignature } from "../utils/payhere.js";

export function paymentMethods(req, res) {
  const config = payhereConfig();
  return res.json({ payhere: Boolean(config), sandbox: Boolean(config?.sandbox) });
}

// Fields the browser posts to PayHere. The amount always comes from the stored order.
export async function startPayhere(req, res) {
  const config = payhereConfig();
  if (!config) return res.status(503).json({ success: false, message: "Card payment is currently unavailable." });
  const { orderId, email } = req.body;
  if (typeof orderId !== "string" || typeof email !== "string") return res.status(400).json({ success: false, message: "Order ID and email are required." });
  try {
    const order = await Order.findOne({ orderId, email: email.trim().toLowerCase(), paymentMethod: "CARD" });
    if (!order) return res.status(404).json({ success: false, message: "Order not found." });
    if (order.status !== "pending" || order.paymentStatus !== "Pending") return res.status(409).json({ success: false, message: "This order can no longer be paid. Please place a new order." });
    const amount = formatAmount(order.total);
    const [firstName, ...rest] = order.name.split(" ");
    const back = `${config.storeUrl}/track-order?order=${encodeURIComponent(order.orderId)}`;
    return res.json({
      action: config.sandbox ? "https://sandbox.payhere.lk/pay/checkout" : "https://www.payhere.lk/pay/checkout",
      fields: {
        merchant_id: config.merchantId, return_url: `${back}&payment=return`, cancel_url: `${back}&payment=cancelled`, notify_url: config.notifyUrl,
        order_id: order.orderId, items: `CAMX order ${order.orderId}`, currency: CURRENCY, amount, hash: paymentHash(config, order.orderId, amount),
        first_name: firstName, last_name: rest.join(" ") || "-", email: order.email, phone: order.phone, address: order.address, city: order.city, country: "Sri Lanka",
      },
    });
  } catch (error) {
    logger.error("PayHere start failed", error);
    return res.status(500).json({ success: false, message: "Unable to start the payment." });
  }
}

// Server-to-server callback: the only thing that can mark a card order as paid.
export async function payhereNotify(req, res) {
  const config = payhereConfig();
  if (!config) return res.status(503).send("Unavailable");
  const body = req.body || {};
  if (!validSignature(config, body)) {
    logger.security("PayHere callback rejected: bad signature", { orderId: String(body.order_id || "").slice(0, 100) });
    return res.status(400).send("Invalid signature");
  }
  try {
    const order = await Order.findOne({ orderId: String(body.order_id), paymentMethod: "CARD" });
    if (!order) return res.status(404).send("Unknown order");
    if (body.payhere_amount !== formatAmount(order.total) || body.payhere_currency !== CURRENCY) {
      logger.security("PayHere callback rejected: amount mismatch", { orderId: order.orderId });
      return res.status(400).send("Amount mismatch");
    }
    const payhere = { paymentId: String(body.payment_id || ""), method: String(body.method || ""), statusCode: String(body.status_code) };
    if (payhere.statusCode === "2") {
      const paid = await Order.findOneAndUpdate(
        { orderId: order.orderId, status: "pending", paymentStatus: "Pending" },
        { $set: { status: "paid", paymentStatus: "Paid", paidAt: new Date(), payhere }, $push: { statusHistory: { status: "paid", at: new Date() } } },
        { returnDocument: "after" },
      );
      if (paid) await notifyOrder(paid);
      else if (order.payhere?.paymentId !== payhere.paymentId || order.paymentStatus !== "Paid") {
        // Money arrived for an order that was already released or paid: staff must refund it.
        await Order.updateOne({ orderId: order.orderId }, { $push: { paymentAudit: { actorEmail: "payhere", reason: `Unexpected payment ${payhere.paymentId}; refund required`, verifiedAmount: order.total, at: new Date() } } });
        logger.security("PayHere payment needs manual refund", { orderId: order.orderId });
      }
    } else if (["-1", "-2"].includes(payhere.statusCode)) {
      await releaseUnpaidOrder(order.orderId, payhere.statusCode === "-1" ? "Payment cancelled" : "Payment failed");
    } else if (payhere.statusCode === "-3") {
      await Order.updateOne({ orderId: order.orderId, paymentStatus: "Paid" }, { $set: { paymentStatus: "Chargedback", payhere }, $push: { paymentAudit: { actorEmail: "payhere", reason: "Chargeback", verifiedAmount: order.total, at: new Date() } } });
    }
    return res.send("OK");
  } catch (error) {
    logger.error("PayHere callback failed", error);
    return res.status(500).send("Retry"); // PayHere retries, and every branch above is safe to repeat.
  }
}
