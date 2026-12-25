import axios from "axios";
import { CURRENCY, formatAmount, payhereConfig, paymentHash, validSignature } from "../utils/payhere.js";

const host = (config) => (config.sandbox ? "https://sandbox.payhere.lk" : "https://www.payhere.lk");
const apiKeys = () => ({ id: process.env.PAYHERE_APP_ID?.trim(), secret: process.env.PAYHERE_APP_SECRET?.trim() });
let token = { value: "", until: 0 };

async function api(config, method, path, data) {
  if (token.until < Date.now()) {
    const { id, secret } = apiKeys();
    const { data: grant } = await axios.post(`${host(config)}/merchant/v1/oauth/token`, "grant_type=client_credentials", { auth: { username: id, password: secret }, headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 15000 });
    token = { value: grant.access_token, until: Date.now() + (Number(grant.expires_in) - 60) * 1000 };
  }
  return (await axios.request({ method, url: `${host(config)}/merchant/v1${path}`, data, headers: { Authorization: `Bearer ${token.value}`, "Content-Type": "application/json" }, timeout: 20000 })).data;
}

// PayHere status codes: 2 paid, 0 pending, -1 cancelled, -2 failed, -3 charged back.
const STATES = { 2: "paid", 0: "pending", "-1": "cancelled", "-2": "failed", "-3": "chargeback" };

export default {
  name: "payhere",
  label: "Card (PayHere)",
  enabled: () => Boolean(payhereConfig()),
  // Refunds and lookups need API keys and PayHere's approval of the server address, separately from checkout.
  canRefund: () => Boolean(payhereConfig() && apiKeys().id && apiKeys().secret),
  canSearch() { return this.canRefund(); },

  start(order) {
    const config = payhereConfig();
    const amount = formatAmount(order.total);
    const [firstName, ...rest] = order.name.split(" ");
    const back = `${config.storeUrl}/track-order?order=${encodeURIComponent(order.orderId)}`;
    return {
      action: `${host(config)}/pay/checkout`,
      fields: {
        merchant_id: config.merchantId, return_url: `${back}&payment=return`, cancel_url: `${back}&payment=cancelled`, notify_url: config.notifyUrl,
        order_id: order.orderId, items: `CAMX order ${order.orderId}`, currency: CURRENCY, amount, hash: paymentHash(config, order.orderId, amount),
        first_name: firstName, last_name: rest.join(" ") || "-", email: order.email, phone: order.phone, address: order.address, city: order.city, country: "Sri Lanka",
      },
    };
  },

  // Returns null unless the message is signed for this merchant.
  readNotification(body) {
    const config = payhereConfig();
    if (!config || !validSignature(config, body)) return null;
    return { orderId: String(body.order_id), paymentId: String(body.payment_id || ""), amount: String(body.payhere_amount), currency: String(body.payhere_currency), method: String(body.method || ""), state: STATES[String(body.status_code)] || "unknown", code: String(body.status_code) };
  },

  async search(orderId) {
    const result = await api(payhereConfig(), "get", `/payment/search?order_id=${encodeURIComponent(orderId)}`);
    return (Array.isArray(result?.data) ? result.data : []).filter((row) => row.order_id === orderId).map((row) => ({ paymentId: String(row.payment_id), amount: formatAmount(row.amount), currency: row.currency, state: { RECEIVED: "paid", REFUNDED: "refunded", CHARGEBACKED: "chargeback" }[row.status] || "unknown", method: row.payment_method?.method || "" }));
  },

  // `certain: false` means PayHere's answer never arrived, so the refund may or may not have happened.
  async refund({ paymentId, amount, full, reason }) {
    let result;
    try { result = await api(payhereConfig(), "post", "/payment/refund", { payment_id: paymentId, description: reason.slice(0, 200), ...(full ? {} : { amount: formatAmount(amount) }) }); }
    catch (error) { return { ok: false, certain: Boolean(error.response && error.response.status < 500), message: error.response?.data?.msg || error.message }; }
    return result?.status === 1 ? { ok: true, reference: String(result.data ?? "") } : { ok: false, certain: true, message: result?.msg || "PayHere refused the refund" };
  },
};
