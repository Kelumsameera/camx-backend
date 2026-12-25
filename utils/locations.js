import Location from "../models/Location.js";
import Product from "../models/Product.js";
import { fail } from "./http.js";

// `Product.stock` stays the total of every location. Only what is held away from the main store is written down
// (`Product.stockElsewhere`); the main store has the rest. Products from before branches existed need no change.
export const MAIN = "main";
const mainStore = { code: MAIN, name: "Main store", kind: "store", address: "", phone: "", active: true };

export async function listLocations() {
  const saved = await Location.find().sort({ createdAt: 1 }).lean();
  return [saved.find((entry) => entry.code === MAIN) || mainStore, ...saved.filter((entry) => entry.code !== MAIN)];
}
export async function needLocation(code = MAIN, { store = false } = {}) {
  const location = (await listLocations()).find((entry) => entry.code === code && entry.active);
  if (!location) throw fail(400, "Choose one of your active locations.");
  if (store && location.kind !== "store") throw fail(400, `${location.name} is a warehouse, so it has no till.`);
  return location;
}

const matches = (entry, sku) => (entry.variantSku || "") === (sku || "");
export const heldElsewhere = (product, sku = "") => (product.stockElsewhere || []).filter((entry) => matches(entry, sku)).reduce((sum, entry) => sum + entry.quantity, 0);
// { main: 4, kandy: 2 } for a product, or for one option of it.
export function stockByLocation(product, sku = "") {
  const total = sku ? product.variants.find((variant) => variant.sku === sku)?.stock || 0 : product.stock;
  const result = { [MAIN]: total - heldElsewhere(product, sku) };
  for (const entry of product.stockElsewhere || []) if (matches(entry, sku) && entry.quantity) result[entry.location] = entry.quantity;
  return result;
}

// Call straight after the total changed, in the same transaction and with the product that change returned: the
// document is then already locked by this transaction, so nobody else can move its stock in between.
// Without a location, goods are taken from one place when one place has enough, the main store first.
export async function placeStock({ product, variantSku = "", change, location, session }) {
  const now = stockByLocation(product, variantSku);
  const before = { ...now, [MAIN]: now[MAIN] - change };
  let parts;
  if (location || change > 0) {
    const code = location || MAIN;
    if (change < 0 && (before[code] || 0) < -change) throw fail(409, `There is not enough stock of ${product.name} at this location.`);
    parts = [{ location: code, quantity: Math.abs(change) }];
  } else {
    let left = -change;
    const order = Object.entries(before).filter(([, quantity]) => quantity > 0).sort(([a, x], [b, y]) => (b === MAIN) - (a === MAIN) || y - x);
    const whole = order.find(([, quantity]) => quantity >= left);
    parts = [];
    for (const [code, quantity] of whole ? [whole] : order) if (left > 0) { const taken = Math.min(left, quantity); parts.push({ location: code, quantity: taken }); left -= taken; }
    if (left) throw fail(409, `There is not enough stock of ${product.name}.`);
  }
  if (parts.some((part) => part.location !== MAIN)) {
    const entries = (product.stockElsewhere || []).map(({ location: code, variantSku: sku, quantity }) => ({ location: code, variantSku: sku || "", quantity }));
    for (const part of parts.filter((item) => item.location !== MAIN)) {
      const signed = change < 0 ? -part.quantity : part.quantity;
      const entry = entries.find((item) => item.location === part.location && matches(item, variantSku));
      if (entry) entry.quantity += signed; else entries.push({ location: part.location, variantSku, quantity: signed });
    }
    await Product.updateOne({ productId: product.productId }, { $set: { stockElsewhere: entries.filter((entry) => entry.quantity > 0) } }, { session });
  }
  return parts;
}
