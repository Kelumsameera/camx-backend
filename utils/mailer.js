import nodemailer from "nodemailer";
import logger from "./logger.js";

let transporter;
export const mailEnabled = () => Boolean(process.env.EMAIL && process.env.GMAIL_APP_PASSWORD);

export async function sendMail(message) {
  transporter ||= nodemailer.createTransport({ service: "gmail", auth: { user: process.env.EMAIL, pass: process.env.GMAIL_APP_PASSWORD } });
  for (let attempt = 1; ; attempt += 1) {
    try { return await transporter.sendMail({ from: process.env.EMAIL, ...message }); }
    catch (error) {
      if (attempt === 3 || error.code === "EAUTH") throw error; // Wrong credentials never succeed on retry.
      await new Promise((resolve) => { setTimeout(resolve, attempt * 1000); });
    }
  }
}

const STATUS_TEXT = {
  pending: "We have received your order.",
  paid: "We have verified your payment.",
  confirmed: "Your order is confirmed.",
  processing: "We are preparing your order.",
  packed: "Your order is packed and waiting for the courier.",
  returned: "We have received your returned order.",
  shipped: "Your order is on its way.",
  delivered: "Your order has been delivered.",
  cancelled: "Your order has been cancelled.",
  refunded: "Your order has been refunded.",
};

export function notifyLowStock(products) {
  if (!mailEnabled() || !products.length) return;
  sendMail({ to: process.env.EMAIL, subject: "CAMX.lk low stock", text: products.map((product) => `${product.name}: ${product.stock} left`).join("\n") })
    .catch((error) => logger.error("Low stock alert failed", error));
}

// Best effort: a mail failure must never fail or delay the order itself.
export function notifyOrder(order) {
  if (!mailEnabled() || !order.email || order.email.endsWith("@store.local") || !STATUS_TEXT[order.status]) return;
  const lines = [
    `Hello ${order.name},`, "", STATUS_TEXT[order.status], "",
    `Order: ${order.orderId}`,
    ...order.items.map((item) => `- ${item.name}${item.variantName ? ` (${item.variantName})` : ""} x${item.quantity}`),
    `Total: LKR ${order.total.toFixed(2)}`,
    ...(order.trackingNumber ? ["", `Courier: ${order.courier || "-"}`, `Tracking number: ${order.trackingNumber}`] : []),
    "", "CAMX.lk",
  ];
  sendMail({ to: order.email, subject: `CAMX.lk order ${order.status}: ${order.orderId}`, text: lines.join("\n") })
    .catch((error) => logger.error("Order notification failed", error));
}
