import mongoose from "mongoose";
import Category from "../models/Category.js";
import Product from "../models/Product.js";
import Setting from "../models/Setting.js";
import { fail, guard, plain } from "../utils/http.js";
import { cents } from "../utils/orderFinancials.js";
import { checkBuild, missingSpecs, SLOTS } from "../utils/pcRules.js";

const VISIBLE = { isAvailable: { $ne: false }, isPublished: { $ne: false } };
const CARD = "productId name price labelPrice images stock isAvailable brand variants preorder attributes category";
const configOf = async () => (await Setting.findOne({ key: "store" }).select("pcBuilder").lean())?.pcBuilder || { enabled: false, slots: {} };
const open = async () => { const config = await configOf(); if (!config.enabled) throw fail(404, "The PC builder is not available."); return config; };
// The chosen categories and everything nested below them.
async function branches(ids) {
  const all = await Category.find().select("parent").lean();
  const found = (ids || []).map(String);
  for (const id of found) found.push(...all.filter((entry) => String(entry.parent) === id && !found.includes(String(entry._id))).map((entry) => String(entry._id)));
  return found.map((id) => new mongoose.Types.ObjectId(id));
}

export const readBuilder = guard(async (req, res) => {
  const { slots } = await open();
  return res.json({ slots: Object.entries(SLOTS).filter(([name]) => slots?.[name]?.length).map(([name, slot]) => ({ name, label: slot.label, required: Boolean(slot.required), many: slot.many || 1 })) });
});
export const builderParts = guard(async (req, res) => {
  const { slots } = await open();
  const { slot } = req.params;
  if (!Object.hasOwn(SLOTS, slot) || !slots?.[slot]?.length) throw fail(404, "Unknown part.");
  const q = plain(req.query.q, 80);
  const filter = { ...VISIBLE, stock: { $gt: 0 }, category: { $in: await branches(slots[slot]) }, ...(q ? { name: new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") } : {}) };
  return res.json(await Product.find(filter).select(CARD).sort({ price: 1, _id: 1 }).limit(100).lean());
});
export const checkParts = guard(async (req, res) => {
  const { slots } = await open();
  const chosen = req.body.parts && typeof req.body.parts === "object" ? req.body.parts : {};
  const parts = {};
  const items = [];
  for (const [slot, rules] of Object.entries(SLOTS)) {
    const lines = Array.isArray(chosen[slot]) ? chosen[slot] : [];
    if (!lines.length) continue;
    if (lines.length > (rules.many || 1)) throw fail(400, `Choose at most ${rules.many || 1} of ${rules.label.toLowerCase()}.`);
    const allowed = (await branches(slots?.[slot])).map(String);
    parts[slot] = [];
    for (const line of lines) {
      if (typeof line?.productId !== "string" || !Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > 10) throw fail(400, "Check the chosen parts.");
      const product = await Product.findOne({ productId: line.productId, ...VISIBLE }).select(CARD).lean();
      if (!product || !allowed.includes(String(product.category))) throw fail(400, `${rules.label}: that product is no longer available here.`);
      const option = product.variants?.find((variant) => variant.sku === line.variantSku);
      if (product.variants?.length && !option) throw fail(400, `Choose an option of ${product.name}.`);
      if ((option || product).stock < line.quantity) throw fail(409, `Only ${(option || product).stock} of ${product.name} in stock.`);
      parts[slot].push({ product, quantity: line.quantity });
      items.push({ slot, productId: product.productId, variantSku: option?.sku || "", name: product.name, option: option?.name || "", quantity: line.quantity, price: (option || product).price });
    }
  }
  const checks = checkBuild(parts);
  const missing = Object.entries(SLOTS).filter(([slot, rules]) => rules.required && slots?.[slot]?.length && !parts[slot]).map(([, rules]) => rules.label);
  return res.json({ items, checks, missing, total: items.reduce((sum, item) => sum + cents(item.price) * item.quantity, 0) / 100, compatible: !checks.some((check) => check.status === "problem"), confirmed: !missing.length && checks.length > 0 && checks.every((check) => check.status === "ok") });
});

// For staff: which categories feed each part, and which products still lack the specifications the checks need.
export const readSetup = guard(async (req, res) => {
  const config = await configOf();
  const slots = [];
  for (const [name, slot] of Object.entries(SLOTS)) {
    const categories = (config.slots?.[name] || []).map(String);
    const products = categories.length ? await Product.find({ category: { $in: await branches(categories) }, isPublished: { $ne: false } }).select("productId name attributes").sort({ name: 1 }).limit(500).lean() : [];
    slots.push({ name, label: slot.label, needs: slot.needs, categories, products: products.length, incomplete: products.map((product) => ({ productId: product.productId, name: product.name, missing: missingSpecs(name, product) })).filter((product) => product.missing.length) });
  }
  return res.json({ enabled: Boolean(config.enabled), slots });
});
export const saveSetup = guard(async (req, res) => {
  const slots = {};
  for (const name of Object.keys(SLOTS)) {
    const ids = req.body.slots?.[name] || [];
    if (!Array.isArray(ids) || ids.length > 20 || ids.some((id) => !mongoose.isValidObjectId(id))) throw fail(400, "Choose categories from the list.");
    if (await Category.countDocuments({ _id: { $in: ids } }) !== new Set(ids).size) throw fail(400, "One of the categories no longer exists.");
    slots[name] = ids;
  }
  const enabled = req.body.enabled === true;
  if (enabled && !["cpu", "motherboard"].every((name) => slots[name].length)) throw fail(400, "Choose categories for at least the processor and the motherboard first.");
  await Setting.updateOne({ key: "store" }, { $set: { pcBuilder: { enabled, slots } } }, { upsert: true });
  return res.json({ success: true });
});
