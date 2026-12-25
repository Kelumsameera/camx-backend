import payhere from "./payhere.js";

// A gateway provides: name, label, enabled(), start(order), readNotification(body), canSearch(), search(orderId),
// canRefund() and refund({ paymentId, amount, full, reason }). Another one, such as WEBXPAY, is added by writing
// that file and listing it here. Only PayHere exists today.
const providers = { payhere };
export const providerFor = (name) => (Object.hasOwn(providers, name) ? providers[name] : null);
export const enabledProviders = () => Object.values(providers).filter((provider) => provider.enabled());
