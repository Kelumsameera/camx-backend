import crypto from "node:crypto";

export const CURRENCY = "LKR";
const md5 = (input) => crypto.createHash("md5").update(input).digest("hex").toUpperCase();

// Credentials alone never switch payments on: PAYHERE_ENABLED must be set deliberately.
export function payhereConfig() {
  const { PAYHERE_ENABLED, PAYHERE_MERCHANT_ID: merchantId, PAYHERE_MERCHANT_SECRET: secret, PAYHERE_SANDBOX, PAYHERE_NOTIFY_URL: notifyUrl, STORE_URL: storeUrl } = process.env;
  if (PAYHERE_ENABLED?.trim() !== "true" || !merchantId || !secret || !notifyUrl || !storeUrl) return null;
  return { merchantId: merchantId.trim(), secret: secret.trim(), sandbox: PAYHERE_SANDBOX?.trim() !== "false", notifyUrl: notifyUrl.trim(), storeUrl: storeUrl.trim().replace(/\/+$/, "") };
}

export const formatAmount = (value) => Number(value).toFixed(2);
export const paymentHash = (config, orderId, amount) => md5(`${config.merchantId}${orderId}${amount}${CURRENCY}${md5(config.secret)}`);

export function validSignature(config, body) {
  const expected = md5(`${body.merchant_id}${body.order_id}${body.payhere_amount}${body.payhere_currency}${body.status_code}${md5(config.secret)}`);
  const received = String(body.md5sig || "");
  return body.merchant_id === config.merchantId && received.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
}
