import crypto from "node:crypto";
import Product from "../models/Product.js";
import Quote from "../models/Quote.js";
import { can } from "../middleware/auth.js";
import { isValidEmail, parsePagination } from "../middleware/validate.js";
import { queueEmailSafely } from "../utils/emailQueue.js";
import { fail, guard } from "../utils/http.js";
import { alertAddress, storeUrl } from "../utils/mailer.js";
import { cents } from "../utils/orderFinancials.js";
import { createOrderTransaction } from "../utils/orderTransactions.js";
import { hmac, safeEqual, sha256 } from "../utils/secrets.js";
import { sanitizeText } from "../utils/xssSanitizer.js";

const text = (value, max, label) => { if (value === undefined || value === null) return ""; if (typeof value !== "string" || value.length > max) throw fail(400, `${label} is too long.`); return sanitizeText(value); };
// The link secret can be made again from the number, so reminders and resends keep the same link.
const tokenFor = (number) => hmac("quote-link", number).slice(0, 40);
const linkFor = (quote) => storeUrl(`/quote/${quote.number}?key=${tokenFor(quote.number)}`);
const expired = (quote) => quote.status === "sent" && quote.validUntil && quote.validUntil < new Date();
const shown = (quote) => { const { history, tokenHash, ...rest } = quote.toObject(); return { ...rest, expired: Boolean(expired(quote)) }; };

function readCustomer(body, needAddress = false) {
  const customer = { name: text(body.name, 100, "Name"), email: String(body.email || "").trim().toLowerCase(), phone: text(body.phone, 20, "Phone"), company: text(body.company, 150, "Company"), address: text(body.address, 300, "Address"), city: text(body.city, 80, "City"), district: text(body.district, 40, "District") };
  if (!customer.name) throw fail(400, "Please enter your name.");
  if (!isValidEmail(customer.email) || customer.email.length > 254) throw fail(400, "Please enter a valid email address.");
  if (!/^\+?[\d\s()-]{9,20}$/.test(customer.phone)) throw fail(400, "Please enter a valid phone number.");
  if (needAddress && !(customer.address && customer.city && customer.district)) throw fail(400, "A delivery address, city and district are needed to create an order.");
  return customer;
}
// Names come from the catalogue. Prices are never taken from a customer.
async function readItems(list, priced) {
  if (!Array.isArray(list) || list.length > 50) throw fail(400, "A quotation can have 50 lines at most.");
  const products = new Map((await Product.find({ productId: { $in: list.map((item) => String(item?.productId || "")) }, isPublished: { $ne: false } }).lean()).map((product) => [product.productId, product]));
  return list.map((item) => {
    if (!Number.isSafeInteger(item?.quantity) || item.quantity < 1 || item.quantity > 100000) throw fail(400, "Enter a whole number for every quantity.");
    const product = products.get(item.productId);
    if (item.productId && !product) throw fail(400, "One of the products is no longer available.");
    const option = product?.variants?.find((variant) => variant.sku === item.variantSku);
    if (product?.variants?.length && !option) throw fail(400, `Choose an option for ${product.name}.`);
    const name = product ? [product.name, option?.name].filter(Boolean).join(", ") : text(item.name, 200, "Item name");
    if (!name) throw fail(400, "Every line needs a name.");
    const unitPrice = priced && item.unitPrice !== null && item.unitPrice !== undefined && item.unitPrice !== "" ? cents(item.unitPrice, `Price of ${name}`) / 100 : null;
    return { productId: product?.productId || "", variantSku: option?.sku || "", name, quantity: item.quantity, unitPrice };
  });
}

export const requestQuote = guard(async (req, res) => {
  const customer = readCustomer(req.body);
  const message = text(req.body.message, 3000, "Message");
  const items = await readItems(req.body.items || [], false);
  if (!items.length && message.length < 10) throw fail(400, "Add products or describe what you need.");
  const number = `Q-${new Date().getFullYear()}-${crypto.randomBytes(5).toString("hex").toUpperCase()}`;
  const quote = await Quote.create({ number, tokenHash: sha256(tokenFor(number)), kind: ["bulk", "business"].includes(req.body.kind) ? req.body.kind : "quotation", customer, message, items, userEmail: req.user?.email || null, history: [{ status: "requested" }] });
  await queueEmailSafely({ to: customer.email, template: "quote_received", reference: number, dedupeKey: `quote_received:${number}`, data: { name: customer.name, number, url: linkFor(quote) } });
  if (alertAddress()) await queueEmailSafely({ to: alertAddress(), template: "quote_request", reference: number, data: { number, name: customer.name, company: customer.company || "-", count: items.length, url: storeUrl(`/admin/quotes/${number}`) } });
  return res.status(201).json({ number, key: tokenFor(number) });
});

// A customer opens it with the secret link, or signed in as the person who asked.
async function ownQuote(req) {
  const quote = await Quote.findOne({ number: req.params.number }).select("+tokenHash");
  const key = req.query.key || req.body?.key;
  const allowed = quote && ((typeof key === "string" && safeEqual(sha256(key), quote.tokenHash)) || (req.user && quote.userEmail === req.user.email) || can(req, "support") || can(req, "orders"));
  if (!allowed) throw fail(404, "Quotation not found.");
  return quote;
}
export const readQuote = guard(async (req, res) => res.json(shown(await ownQuote(req))));
export const answerQuote = guard(async (req, res) => {
  const quote = await ownQuote(req);
  const status = req.body.answer === "accept" ? "accepted" : req.body.answer === "decline" ? "declined" : null;
  if (!status) throw fail(400, "Accept or decline the quotation.");
  if (expired(quote)) throw fail(409, "This quotation has expired. Ask us for a new one.");
  const updated = await Quote.findOneAndUpdate({ _id: quote._id, status: "sent", updatedAt: quote.updatedAt }, { $set: { status }, $push: { history: { status, actorEmail: req.user?.email || quote.customer.email, at: new Date() } } }, { returnDocument: "after" });
  if (!updated) throw fail(409, "This quotation was changed. Refresh the page.");
  if (alertAddress()) await queueEmailSafely({ to: alertAddress(), template: "quote_answer", reference: quote.number, data: { number: quote.number, answer: status, name: quote.customer.name, url: storeUrl(`/admin/quotes/${quote.number}`) } });
  return res.json(shown(updated));
});
export const myQuotes = guard(async (req, res) => res.json((await Quote.find({ userEmail: req.user.email }).sort({ createdAt: -1 }).limit(100)).map(shown)));

export const listQuotes = guard(async (req, res) => {
  const { page, limit, skip } = parsePagination(req, 25, 100);
  const filter = Object.hasOwn({ requested: 1, sent: 1, accepted: 1, declined: 1, ordered: 1, closed: 1 }, String(req.query.status)) ? { status: req.query.status } : {};
  const [entries, total] = await Promise.all([Quote.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit), Quote.countDocuments(filter)]);
  return res.json({ entries: entries.map(shown), page, total, totalPages: Math.ceil(total / limit) });
});
export const saveQuote = guard(async (req, res) => {
  const { number } = req.params;
  const items = await readItems(req.body.items || [], true);
  const subtotalCents = items.reduce((sum, item) => sum + cents(item.unitPrice ?? 0) * item.quantity, 0);
  const [discount, delivery] = [cents(req.body.discount ?? 0, "Discount"), cents(req.body.delivery ?? 0, "Delivery")];
  if (discount > subtotalCents) throw fail(400, "The discount is higher than the subtotal.");
  const validUntil = req.body.validUntil ? new Date(req.body.validUntil) : null;
  if (validUntil && Number.isNaN(validUntil.getTime())) throw fail(400, "Choose a valid date.");
  const send = req.body.send === true;
  if (send && (!items.length || items.some((item) => item.unitPrice === null))) throw fail(400, "Give every line a price before sending.");
  if (send && (!validUntil || validUntil <= new Date())) throw fail(400, "Choose a future date until which the prices are valid.");
  const change = { customer: readCustomer(req.body.customer || {}), items, discount: discount / 100, delivery: delivery / 100, subtotal: subtotalCents / 100, total: (subtotalCents - discount + delivery) / 100, terms: text(req.body.terms, 3000, "Terms"), validUntil, ...(send ? { status: "sent" } : {}) };
  const quote = await Quote.findOneAndUpdate({ number, status: { $in: send ? ["requested", "sent", "declined"] : ["requested"] } }, { $set: change, ...(send ? { $push: { history: { status: "sent", actorEmail: req.user.email, at: new Date() } } } : {}) }, { returnDocument: "after", runValidators: true });
  if (!quote) throw fail(409, "This quotation can no longer be changed. Refresh the page.");
  if (send) await queueEmailSafely({ to: quote.customer.email, template: "quote_ready", reference: number, data: { name: quote.customer.name, number, total: quote.total.toLocaleString("en-LK", { minimumFractionDigits: 2 }), date: validUntil.toLocaleDateString("en-GB", { timeZone: "Asia/Colombo", day: "numeric", month: "long", year: "numeric" }), url: linkFor(quote) } });
  return res.json(shown(quote));
});
export const closeQuote = guard(async (req, res) => {
  const quote = await Quote.findOneAndUpdate({ number: req.params.number, status: { $in: ["requested", "sent", "accepted", "declined"] } }, { $set: { status: "closed" }, $push: { history: { status: "closed", actorEmail: req.user.email, at: new Date() } } }, { returnDocument: "after" });
  if (!quote) throw fail(409, "This quotation is already finished.");
  return res.json(shown(quote));
});
// The order uses the agreed prices, takes stock like any other order, and can only be created once per quotation.
export const orderFromQuote = guard(async (req, res) => {
  const quote = await Quote.findOne({ number: req.params.number });
  if (!quote || !["accepted", "ordered"].includes(quote.status)) throw fail(409, "The customer has to accept the quotation first.");
  if (quote.items.some((item) => !item.productId)) throw fail(409, "Lines that are not catalogue products cannot be turned into an online order.");
  const customer = readCustomer(quote.customer.toObject(), true);
  const items = quote.items.map(({ productId, variantSku, quantity }) => ({ productId, quantity, ...(variantSku ? { variantSku } : {}) })).sort((a, b) => a.productId.localeCompare(b.productId));
  const { order } = await createOrderTransaction({
    key: `quote-${quote.number}`, scope: "quotation", fingerprint: sha256(JSON.stringify([quote.number, items, quote.total])), items, paymentMethod: "COD", discountPercent: 0, couponCode: null, isPOS: false, userEmail: quote.userEmail,
    customer: { ...customer, notes: `Quotation ${quote.number}`, customerName: customer.name, customerPhone: customer.phone },
    agreed: { prices: Object.fromEntries(quote.items.map((item) => [`${item.productId}|${item.variantSku}`, item.unitPrice])), discount: quote.discount, delivery: quote.delivery },
  });
  await Quote.updateOne({ _id: quote._id, status: "accepted" }, { $set: { status: "ordered", orderId: order.orderId }, $push: { history: { status: "ordered", actorEmail: req.user.email, at: new Date() } } });
  return res.status(201).json({ orderId: order.orderId });
});
