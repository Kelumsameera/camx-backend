import Order from "../models/Order.js";
import logger from "../utils/logger.js";
import { providerFor } from "../payments/index.js";
import { payhereConfig } from "../utils/payhere.js";
import { applyGatewayEvent } from "../utils/settlement.js";

export function paymentMethods(req, res) {
  const config = payhereConfig();
  return res.json({ payhere: Boolean(config), sandbox: Boolean(config?.sandbox) });
}

// Fields the browser posts to PayHere. The amount always comes from the stored order.
export async function startPayhere(req, res) {
  const provider = providerFor("payhere");
  if (!provider.enabled()) return res.status(503).json({ success: false, message: "Card payment is currently unavailable." });
  const { orderId, email } = req.body;
  if (typeof orderId !== "string" || typeof email !== "string") return res.status(400).json({ success: false, message: "Order ID and email are required." });
  try {
    const order = await Order.findOne({ orderId, email: email.trim().toLowerCase(), paymentMethod: "CARD" });
    if (!order) return res.status(404).json({ success: false, message: "Order not found." });
    if (order.status !== "pending" || order.paymentStatus !== "Pending") return res.status(409).json({ success: false, message: "This order can no longer be paid. Please place a new order." });
    return res.json(provider.start(order));
  } catch (error) {
    logger.error("PayHere start failed", error);
    return res.status(500).json({ success: false, message: "Unable to start the payment." });
  }
}

// Server-to-server callback: the only thing that can mark a card order as paid.
export async function payhereNotify(req, res) {
  const provider = providerFor("payhere");
  if (!provider.enabled()) return res.status(503).send("Unavailable");
  const event = provider.readNotification(req.body || {});
  if (!event) {
    logger.security("PayHere callback rejected: bad signature", {});
    return res.status(400).send("Invalid signature");
  }
  try {
    const result = await applyGatewayEvent(event);
    return res.status(result.status).send(result.message);
  } catch (error) {
    logger.error("PayHere callback failed", error);
    return res.status(500).send("Retry"); // PayHere tries again, and repeating is safe.
  }
}
