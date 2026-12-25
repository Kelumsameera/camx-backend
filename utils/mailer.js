import { queueEmail, queueEmailSafely } from "./emailQueue.js";

export const storeUrl = (path = "") => (process.env.STORE_URL ? `${process.env.STORE_URL.trim().replace(/\/+$/, "")}${path}` : "");
export const alertAddress = () => (process.env.ADMIN_ALERT_EMAIL || process.env.EMAIL || "").trim();

const publicOrder = ({ orderId, items, subtotal, discountGiven, shipping, total, courier, trackingNumber }) => ({
  orderId, subtotal, discountGiven, shipping, total, courier, trackingNumber,
  items: items.map(({ name, variantName, quantity, unitPrice }) => ({ name, variantName, quantity, unitPrice })),
});

export function orderEmail(order, template, extra = {}) {
  return {
    to: order.email, template, reference: order.orderId, dedupeKey: `${template}:${order.orderId}${extra.key ? `:${extra.key}` : ""}`,
    data: { name: order.name, orderId: order.orderId, order: publicOrder(order), url: storeUrl(order.userEmail ? `/orders/${order.orderId}` : `/track-order?order=${encodeURIComponent(order.orderId)}`), ...extra.data },
  };
}

// Tells the customer about the order's current status. Inside a transaction, pass its session.
export function notifyOrder(order, session) {
  const message = orderEmail(order, `order_${order.status}`);
  return session ? queueEmail({ ...message, session }) : queueEmailSafely(message);
}

export function notifyLowStock(products) {
  if (!products.length || !alertAddress()) return null;
  return queueEmailSafely({ to: alertAddress(), template: "low_stock", data: { list: products.map((product) => `${product.name}: ${product.stock} left`).join("\n") } });
}
