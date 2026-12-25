function fail(statusCode, message) { const error = new Error(message); error.statusCode = statusCode; throw error; }
export function cents(value, label = "Amount", statusCode = 400) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value * 100)) || Math.abs(value * 100 - Math.round(value * 100)) > 0.00001) fail(statusCode, `${label} must be a nonnegative amount with up to two decimals.`);
  return Math.round(value * 100);
}
export function discountPercentage(value = 0) {
  cents(value, "Discount percentage");
  if (value > 100) fail(400, "Discount percentage must be between 0 and 100.");
  return value;
}
export function calculateFinancials(products, { isPOS = false, district = "Colombo", discountPercent = 0, couponCents = 0, shipping: configured = null } = {}) {
  const subtotalCents = products.reduce((sum, product) => sum + cents(Number(product.price), "Product price", 409) * product.quantity, 0);
  if (!Number.isSafeInteger(subtotalCents)) fail(400, "Order total is too large.");
  const percentage = discountPercentage(discountPercent);
  if (!isPOS && percentage !== 0) fail(400, "Customer checkout discounts are not supported.");
  const discountCents = isPOS ? Math.round(subtotalCents * percentage / 100) : couponCents;
  let shippingCents = 0;
  if (!isPOS) {
    const rates = configured?.districtRates instanceof Map ? Object.fromEntries(configured.districtRates) : configured?.districtRates;
    if (configured) shippingCents = cents(rates && Object.hasOwn(rates, district) ? rates[district] : configured.flatRate, "Configured delivery rate", 503);
    else shippingCents = cents(Number(process.env.SHIPPING_FLAT_RATE ?? 0), "Configured delivery rate", 503);
    if (!configured && process.env.SHIPPING_DISTRICT_RATES) {
      let rates;
      try { rates = JSON.parse(process.env.SHIPPING_DISTRICT_RATES); } catch { fail(503, "Delivery rates are misconfigured."); }
      if (!rates || typeof rates !== "object" || Array.isArray(rates)) fail(503, "Delivery rates are misconfigured.");
      for (const value of Object.values(rates)) cents(value, "Configured district rate", 503);
      if (Object.hasOwn(rates, district)) shippingCents = cents(rates[district], "Configured district rate", 503);
    }
    const threshold = configured ? configured.freeThreshold ?? undefined : process.env.SHIPPING_FREE_THRESHOLD;
    if ((products.length > 0 && products.every(product => product.shippingOptions?.freeDelivery === true)) || (threshold !== undefined && threshold !== "" && subtotalCents >= cents(Number(threshold), "Free delivery threshold", 503))) shippingCents = 0;
  }
  const totalCents = subtotalCents - discountCents + shippingCents;
  if (!Number.isSafeInteger(totalCents)) fail(400, "Order total is too large.");
  return { subtotal: subtotalCents / 100, discountGiven: discountCents / 100, discountPercent: percentage, shipping: shippingCents / 100, total: totalCents / 100 };
}

// What the shop kept: partial refunds are taken off.
export const netTotal = { $subtract: ["$total", { $ifNull: ["$refundedAmount", 0] }] };
export const paidOrderFilter = { paymentStatus: "Paid", status: { $ne: "cancelled" } };
export const paidOrderExpression = { $and: [{ $eq: ["$paymentStatus", "Paid"] }, { $ne: ["$status", "cancelled"] }] };
