import InventoryLog from "../models/InventoryLog.js";
import Product from "../models/Product.js";
import { fail } from "./http.js";

// The one way stock changes outside checkout. The filter makes it impossible to go below zero, however many
// changes run together, and the movement is recorded in the same transaction.
export async function moveStock({ productId, variantSku = "", change, reason, session, actorEmail = null, reference = "", note = "", unitCost }) {
  if (!Number.isSafeInteger(change) || change === 0) throw fail(400, "Enter a whole number of items.");
  const need = change < 0 ? { $gte: -change } : { $gte: 0 };
  const product = await Product.findOneAndUpdate(
    { productId, stock: need, ...(variantSku ? { variants: { $elemMatch: { sku: variantSku, stock: need } } } : { "variants.0": { $exists: false } }) },
    { $inc: { stock: change, ...(variantSku ? { "variants.$.stock": change } : {}) } }, { session, returnDocument: "after" });
  if (!product) {
    const current = await Product.findOne({ productId }).session(session);
    if (!current) throw fail(404, "Product not found.");
    if (current.variants.length && !current.variants.some((variant) => variant.sku === variantSku)) throw fail(400, `Choose an option of ${current.name}.`);
    if (!current.variants.length && variantSku) throw fail(400, `${current.name} has no such option.`);
    throw fail(409, `There is not enough stock of ${current.name}.`);
  }
  const before = product.stock - change;
  if (product.stock === 0 && !product.preorder?.enabled) await Product.updateOne({ productId }, { $set: { isAvailable: false } }, { session });
  if (before === 0 && change > 0) await Product.updateOne({ productId }, { $set: { isAvailable: true } }, { session });
  await InventoryLog.create([{ productId, productName: product.name, variantSku, change, reason, actorEmail, reference, note, ...(unitCost === undefined ? {} : { unitCost }) }], { session });
  return product;
}
