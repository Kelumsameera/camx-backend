import InventoryLog from "../models/InventoryLog.js";
import Product from "../models/Product.js";
import { fail } from "./http.js";
import { MAIN, placeStock } from "./locations.js";

// The one way stock changes outside checkout. The filter makes it impossible to go below zero, however many
// changes run together, and the movement is recorded in the same transaction.
// `location: null` takes goods from wherever they are; the answer says where that was.
export async function changeStock({ productId, variantSku = "", change, reason, session, location = MAIN, actorEmail = null, reference = "", orderId = null, note = "", unitCost }) {
  if (!Number.isSafeInteger(change) || change === 0) throw fail(400, "Enter a whole number of items.");
  const need = change < 0 ? { $gte: -change } : { $gte: 0 };
  const product = await Product.findOneAndUpdate(
    { productId, stock: need, ...(variantSku ? { variants: { $elemMatch: { sku: variantSku, stock: need } } } : { "variants.0": { $exists: false } }) },
    { $inc: { stock: change, ...(variantSku ? { "variants.$.stock": change } : {}) } }, { session, returnDocument: "after" }).select("+stockElsewhere");
  if (!product) {
    const current = await Product.findOne({ productId }).session(session);
    if (!current) throw fail(404, "Product not found.");
    if (current.variants.length && !current.variants.some((variant) => variant.sku === variantSku)) throw fail(400, `Choose an option of ${current.name}.`);
    if (!current.variants.length && variantSku) throw fail(400, `${current.name} has no such option.`);
    throw fail(409, `There is not enough stock of ${current.name}.`);
  }
  const parts = await placeStock({ product, variantSku, change, location, session });
  const before = product.stock - change;
  if (product.stock === 0 && !product.preorder?.enabled) await Product.updateOne({ productId }, { $set: { isAvailable: false } }, { session });
  if (before === 0 && change > 0) await Product.updateOne({ productId }, { $set: { isAvailable: true } }, { session });
  await InventoryLog.insertMany(parts.map((part) => ({ productId, productName: product.name, variantSku, change: Math.sign(change) * part.quantity, location: part.location, reason, actorEmail, reference, orderId, note, ...(unitCost === undefined ? {} : { unitCost }) })), { session });
  return { product, parts };
}
export const moveStock = async (options) => (await changeStock(options)).product;

export async function describeProduct({ productId, variantSku }) {
  const product = typeof productId === "string" ? await Product.findOne({ productId }).lean() : null;
  if (!product) throw fail(400, "Choose a product for every line.");
  const option = product.variants?.find((variant) => variant.sku === variantSku);
  if (product.variants?.length && !option) throw fail(400, `Choose an option of ${product.name}.`);
  return { productId, variantSku: option?.sku || "", name: [product.name, option?.name].filter(Boolean).join(", ") };
}
