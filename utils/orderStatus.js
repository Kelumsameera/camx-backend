// Order lifecycle. "paid", "fulfilled" and "COMPLETED" predate this lifecycle and
// stay valid so existing orders keep working; they are never new targets here.
export const TRANSITIONS = {
  pending: ["confirmed", "cancelled"],
  paid: ["confirmed", "refunded"],
  confirmed: ["processing", "cancelled", "refunded"],
  processing: ["packed", "shipped", "cancelled", "refunded"],
  packed: ["shipped", "cancelled", "refunded"],
  shipped: ["delivered", "refunded"],
  delivered: ["returned", "refunded"],
  returned: ["refunded"],
  fulfilled: ["delivered", "refunded"],
  COMPLETED: ["refunded"],
  cancelled: [],
  refunded: [],
};

export const ORDER_STATUSES = Object.keys(TRANSITIONS);
export const TARGET_STATUSES = ["confirmed", "processing", "packed", "shipped", "delivered", "returned", "cancelled"]; // "refunded" is set by the refund workflow only.

const needsPrepayment = (order) => ["BANK_TRANSFER", "BankTransfer", "CARD", "ONLINE"].includes(order.paymentMethod);

// Statuses an admin may move this order to right now, including payment rules.
export function allowedTransitions(order) {
  const paid = order.paymentStatus === "Paid";
  return (TRANSITIONS[order.status] || []).filter((status) => {
    if (status === "refunded") return false;
    if (status === "cancelled") return !paid && order.paymentStatus !== "Chargedback";
    return paid || !needsPrepayment(order); // Transfers and card payments must clear before fulfilment.
  });
}
