import mongoose from "mongoose";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import SpecTemplate from "../models/SpecTemplate.js";
import StockAlert from "../models/StockAlert.js";
import { isValidEmail } from "../middleware/validate.js";
import { queueEmail } from "../utils/emailQueue.js";
import { fail, guard } from "../utils/http.js";
import { storeUrl } from "../utils/mailer.js";
import { moveStock } from "../utils/stock.js";
import { sanitizeText } from "../utils/xssSanitizer.js";

const VISIBLE = { isAvailable: { $ne: false }, isPublished: { $ne: false } };
const CARD = "productId name price labelPrice images stock isAvailable brand variants category preorder";
const pick = async (list) => { const found = await Product.find({ ...VISIBLE, productId: { $in: list } }).select(CARD).lean(); return list.flatMap((id) => found.find((product) => product.productId === id) || []); };

// Accessories are chosen by staff. "Bought together" is their choice too, or else what customers really bought together.
export const relatedProducts = guard(async (req, res) => {
  const product = await Product.findOne({ productId: req.params.productId, isPublished: { $ne: false } }).select("productId accessories boughtTogether bundleItems").lean();
  if (!product) throw fail(404, "Product not found");
  let together = product.boughtTogether || [];
  if (!together.length) {
    const since = new Date(Date.now() - 365 * 86400000);
    together = (await Order.aggregate([
      { $match: { "items.productId": product.productId, createdAt: { $gte: since }, status: { $nin: ["cancelled", "refunded"] } } },
      { $project: { ids: { $setUnion: ["$items.productId"] } } }, { $unwind: "$ids" }, { $match: { ids: { $ne: product.productId } } },
      { $group: { _id: "$ids", orders: { $sum: 1 } } }, { $match: { orders: { $gte: 2 } } }, { $sort: { orders: -1, _id: 1 } }, { $limit: 3 },
    ])).map((row) => row._id);
  }
  const bundle = product.bundleItems || [];
  const parts = await Product.find({ productId: { $in: bundle.map((item) => item.productId) }, isPublished: { $ne: false } }).select(CARD).lean();
  const [accessories, boughtTogether] = await Promise.all([pick(product.accessories || []), pick(together)]);
  return res.json({ accessories, boughtTogether, bundle: bundle.flatMap((item) => { const part = parts.find((entry) => entry.productId === item.productId); return part ? [{ quantity: item.quantity, product: part }] : []; }) });
});

export const addStockAlert = guard(async (req, res) => {
  const { email, variantSku = "" } = req.body;
  if (!isValidEmail(email) || email.length > 254 || typeof variantSku !== "string") throw fail(400, "Enter a valid email address.");
  const product = await Product.findOne({ productId: req.params.productId, isPublished: { $ne: false } }).lean();
  const source = variantSku ? product?.variants?.find((variant) => variant.sku === variantSku) : product;
  if (!source) throw fail(404, "Product not found");
  if (source.stock > 0 && product.isAvailable !== false) throw fail(409, "This product is in stock now.");
  const entry = { productId: product.productId, variantSku, email: email.trim().toLowerCase() };
  await StockAlert.updateOne(entry, { $setOnInsert: entry }, { upsert: true });
  return res.json({ success: true, message: "We will email you once when it is back in stock." });
});

// Runs every minute. An alert and its message are swapped in one transaction, so each person hears exactly once.
export async function sendStockAlerts() {
  const waiting = await StockAlert.distinct("productId");
  if (!waiting.length) return 0;
  let sent = 0;
  for (const product of await Product.find({ productId: { $in: waiting }, stock: { $gt: 0 }, ...VISIBLE }).lean()) {
    for (const alert of await StockAlert.find({ productId: product.productId }).limit(500)) {
      const option = alert.variantSku ? product.variants.find((variant) => variant.sku === alert.variantSku) : null;
      if (alert.variantSku && !(option?.stock > 0)) continue;
      await mongoose.connection.transaction(async (session) => {
        if ((await StockAlert.deleteOne({ _id: alert._id }, { session })).deletedCount !== 1) return;
        await queueEmail({ to: alert.email, template: "back_in_stock", reference: product.productId, data: { product: option ? `${product.name} (${option.name})` : product.name, url: storeUrl(`/products/${encodeURIComponent(product.productId)}`) }, session });
        sent += 1;
      });
    }
  }
  return sent;
}

// Packs components into finished bundles, or takes bundles apart again (a negative quantity).
export const assembleBundle = guard(async (req, res) => {
  const { quantity } = req.body;
  if (!Number.isSafeInteger(quantity) || quantity === 0 || Math.abs(quantity) > 10000) throw fail(400, "Enter how many bundles to pack or take apart.");
  let product;
  await mongoose.connection.transaction(async (session) => {
    const bundle = await Product.findOne({ productId: req.params.productId }).session(session);
    if (!bundle?.bundleItems?.length) throw fail(400, "This product is not a bundle.");
    const shared = { session, actorEmail: req.user.email, reference: bundle.productId, reason: "bundle" };
    for (const item of bundle.bundleItems) await moveStock({ ...shared, productId: item.productId, variantSku: item.variantSku, change: -item.quantity * quantity });
    product = await moveStock({ ...shared, productId: bundle.productId, change: quantity });
  });
  return res.json({ success: true, stock: product.stock });
});

const readTemplate = (body) => ({ name: sanitizeText(String(body.name || "")), category: mongoose.isValidObjectId(body.category) ? body.category : null, fields: Array.isArray(body.fields) ? body.fields.map((field) => sanitizeText(String(field))).filter(Boolean) : [] });
export const listTemplates = guard(async (req, res) => res.json(await SpecTemplate.find().sort({ name: 1 })));
export const createTemplate = guard(async (req, res) => res.status(201).json(await SpecTemplate.create(readTemplate(req.body))), "A template with that name already exists.");
export const updateTemplate = guard(async (req, res) => {
  const template = await SpecTemplate.findByIdAndUpdate(req.params.id, { $set: readTemplate(req.body) }, { returnDocument: "after", runValidators: true });
  if (!template) throw fail(404, "Template not found.");
  return res.json(template);
}, "A template with that name already exists.");
export const deleteTemplate = guard(async (req, res) => { if (!(await SpecTemplate.findByIdAndDelete(req.params.id))) throw fail(404, "Template not found."); return res.json({ success: true }); });
