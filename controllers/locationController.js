import CashierSession from "../models/CashierSession.js";
import Location from "../models/Location.js";
import Product from "../models/Product.js";
import SerialNumber from "../models/SerialNumber.js";
import StockTransfer from "../models/StockTransfer.js";
import User from "../models/User.js";
import { parsePagination } from "../middleware/validate.js";
import { fail, guard, inTransaction, newNumber, plain } from "../utils/http.js";
import { listLocations, MAIN, needLocation, stockByLocation } from "../utils/locations.js";
import { atLocation, readSerials } from "../utils/serials.js";
import { describeProduct, moveStock } from "../utils/stock.js";

export const locations = guard(async (req, res) => res.json(await listLocations()));

const readLocation = (body) => ({ name: plain(body.name, 80), kind: body.kind === "warehouse" ? "warehouse" : "store", address: plain(body.address, 200), phone: plain(body.phone, 30), active: body.active !== false });
export const createLocation = guard(async (req, res) => {
  const code = plain(req.body.code, 20).toLowerCase();
  if (code === MAIN) throw fail(409, "The main store already exists.");
  return res.status(201).json(await Location.create({ ...readLocation(req.body), code }));
}, "Another location already uses that code.");
export const updateLocation = guard(async (req, res) => {
  const { code } = req.params;
  const details = readLocation(req.body);
  if (code === MAIN && (!details.active || details.kind !== "store")) throw fail(400, "The main store always stays open. Products without another location are counted there.");
  const saved = await inTransaction(async (session) => {
    if (!details.active || details.kind === "warehouse") {
      if (await CashierSession.exists({ location: code, status: "open" }).session(session)) throw fail(409, "Close the open tills of this location first.");
    }
    if (!details.active) {
      if (await Product.exists({ stockElsewhere: { $elemMatch: { location: code, quantity: { $gt: 0 } } } }).session(session)) throw fail(409, "Move its stock to another location first.");
      if (await StockTransfer.exists({ $or: [{ from: code }, { to: code }], status: { $in: ["requested", "sent"] } }).session(session)) throw fail(409, "Finish or cancel its open transfers first.");
    }
    return Location.findOneAndUpdate({ code }, { $set: details }, { session, upsert: code === MAIN, returnDocument: "after", runValidators: true });
  });
  if (!saved) throw fail(404, "Location not found.");
  return res.json(saved);
});

const LEVELS = "productId name sku barcode stock variants reorderLevel images trackSerials";
const levelsOf = (product) => (product.variants?.length ? product.variants : [null]).map((option) => ({
  productId: product.productId, name: product.name, variantSku: option?.sku || "", option: option?.name || "", sku: option?.sku || product.sku || "", image: option?.image || product.images?.[0] || "", trackSerials: Boolean(product.trackSerials),
  total: option ? option.stock : product.stock, reorderLevel: product.reorderLevel ?? 5, locations: stockByLocation(product, option?.sku || ""),
}));
export const levels = guard(async (req, res) => {
  const { page, limit, skip } = parsePagination(req, 25, 100);
  const filter = {};
  const q = plain(req.query.q, 100);
  if (q) { const pattern = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); filter.$or = ["name", "sku", "barcode", "productId", "variants.sku"].map((field) => ({ [field]: pattern })); }
  if (typeof req.query.location === "string" && req.query.location && req.query.location !== MAIN) filter.stockElsewhere = { $elemMatch: { location: req.query.location, quantity: { $gt: 0 } } };
  const [products, total] = await Promise.all([Product.find(filter).select(`${LEVELS} +stockElsewhere`).sort({ name: 1, _id: 1 }).skip(skip).limit(limit).lean(), Product.countDocuments(filter)]);
  return res.json({ entries: products.flatMap(levelsOf), page, total, totalPages: Math.ceil(total / limit) });
});
// What the cashier's own branch has, for the till screen. Products held only at the main store are not listed there.
export const tillStock = guard(async (req, res) => {
  const session = await CashierSession.findOne({ cashierEmail: req.user.email.toLowerCase(), status: "open" }).select("location").lean();
  const location = session?.location || MAIN;
  const products = await Product.find(location === MAIN ? { "stockElsewhere.0": { $exists: true } } : {}).select("productId stock variants.sku variants.stock +stockElsewhere").lean();
  return res.json({ location, complete: location !== MAIN, levels: products.flatMap((product) => (product.variants?.length ? product.variants.map((option) => option.sku) : [""]).map((sku) => [product.productId, sku, stockByLocation(product, sku)[location] || 0])) });
});

export const listTransfers = guard(async (req, res) => {
  const { page, limit, skip } = parsePagination(req, 25, 100);
  const { status, location } = req.query;
  const filter = { ...(typeof status === "string" && status ? { status } : {}), ...(typeof location === "string" && location ? { $or: [{ from: location }, { to: location }] } : {}) };
  const [entries, total] = await Promise.all([StockTransfer.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit), StockTransfer.countDocuments(filter)]);
  return res.json({ entries, page, total, totalPages: Math.ceil(total / limit) });
});
export const readTransfer = guard(async (req, res) => {
  const transfer = await StockTransfer.findOne({ number: req.params.number });
  if (!transfer) throw fail(404, "Transfer not found.");
  return res.json(transfer);
});
export const createTransfer = guard(async (req, res) => {
  const [from, to] = [await needLocation(req.body.from), await needLocation(req.body.to)];
  if (from.code === to.code) throw fail(400, "Choose two different locations.");
  if (!Array.isArray(req.body.items) || !req.body.items.length || req.body.items.length > 200) throw fail(400, "Add 1 to 200 products.");
  const items = [];
  for (const line of req.body.items) {
    if (!Number.isSafeInteger(line?.quantity) || line.quantity < 1 || line.quantity > 100000) throw fail(400, "Enter a whole number for every quantity.");
    const serials = readSerials(line.serials);
    if (serials.length && serials.length !== line.quantity) throw fail(400, `Enter ${line.quantity} serial numbers or none.`);
    items.push({ ...await describeProduct(line), quantity: line.quantity, serials });
  }
  if (new Set(items.map((item) => `${item.productId}|${item.variantSku}`)).size !== items.length) throw fail(400, "A product is listed twice.");
  return res.status(201).json(await StockTransfer.create({ number: newNumber("TRF"), from: from.code, to: to.code, items, note: plain(req.body.note, 500), requestedBy: req.user.email }));
});

// Two people cannot send or receive it together: the second one's transaction conflicts, starts again and finds the new status.
const step = (from, work) => guard(async (req, res) => res.json(await inTransaction(async (session) => {
  const transfer = await StockTransfer.findOne({ number: req.params.number }).session(session);
  if (!transfer) throw fail(404, "Transfer not found.");
  if (!from.includes(transfer.status)) throw fail(409, `This transfer is already ${transfer.status}.`);
  await work(transfer, req, session);
  return transfer.save({ session });
})));
const setUnits = async (item, serials, from, to, set, transfer, req, session) => {
  if (!serials.length) return;
  const result = await SerialNumber.updateMany({ productId: item.productId, variantSku: item.variantSku, serial: { $in: serials }, ...from }, { $set: { status: to, ...set }, $push: { history: { status: to, reference: transfer.number, actorEmail: req.user.email, at: new Date() } } }, { session });
  if (result.modifiedCount !== serials.length) throw fail(409, `${item.name}: one of the serial numbers is not in stock at this location.`);
};

export const sendTransfer = step(["requested"], async (transfer, req, session) => {
  await needLocation(transfer.from);
  await needLocation(transfer.to);
  for (const item of transfer.items) {
    const product = await moveStock({ productId: item.productId, variantSku: item.variantSku, change: -item.quantity, location: transfer.from, reason: "transfer_out", session, actorEmail: req.user.email, reference: transfer.number });
    if (product.trackSerials && item.serials.length !== item.quantity) throw fail(400, `${item.name}: this product needs its serial numbers on the transfer.`);
    await setUnits(item, item.serials, { status: "in_stock", location: atLocation(transfer.from) }, "transit", {}, transfer, req, session);
    item.unitCost = (await Product.findOne({ productId: item.productId }).select("costPrice").session(session).lean())?.costPrice;
  }
  Object.assign(transfer, { status: "sent", sentBy: req.user.email, sentAt: new Date() });
});

const putBack = (item, quantity, location, transfer, req, session) => moveStock({ productId: item.productId, variantSku: item.variantSku, change: quantity, location, reason: "transfer_in", session, actorEmail: req.user.email, reference: transfer.number });
export const receiveTransfer = step(["sent"], async (transfer, req, session) => {
  await needLocation(transfer.to);
  const lines = Array.isArray(req.body.items) ? req.body.items : [];
  let short = false;
  for (const item of transfer.items) {
    const line = lines.find((entry) => entry?.productId === item.productId && (entry.variantSku || "") === item.variantSku);
    const received = line?.received;
    if (!Number.isSafeInteger(received) || received < 0 || received > item.quantity) throw fail(400, `${item.name}: enter how many arrived, 0 to ${item.quantity}.`);
    const arrived = received === item.quantity ? item.serials : readSerials(line.serials);
    if (item.serials.length && (arrived.length !== received || arrived.some((serial) => !item.serials.includes(serial)))) throw fail(400, `${item.name}: enter the ${received} serial numbers that arrived.`);
    if (received) await putBack(item, received, transfer.to, transfer, req, session);
    await setUnits(item, item.serials.filter((serial) => arrived.includes(serial)), { status: "transit" }, "in_stock", { location: transfer.to }, transfer, req, session);
    await setUnits(item, item.serials.filter((serial) => !arrived.includes(serial)), { status: "transit" }, "missing", {}, transfer, req, session);
    item.received = received;
    if (item.serials.length) item.receivedSerials = arrived;
    short ||= received < item.quantity;
  }
  const receivedNote = plain(req.body.note, 500);
  if (short && !receivedNote) throw fail(400, "Something is missing. Write a note that explains it.");
  Object.assign(transfer, { status: "received", receivedNote, receivedBy: req.user.email, receivedAt: new Date() });
});
export const cancelTransfer = step(["requested", "sent"], async (transfer, req, session) => {
  if (transfer.status === "sent") for (const item of transfer.items) {
    await putBack(item, item.quantity, transfer.from, transfer, req, session);
    await setUnits(item, item.serials, { status: "transit" }, "in_stock", { location: transfer.from }, transfer, req, session);
  }
  Object.assign(transfer, { status: "cancelled", cancelledBy: req.user.email });
});

export const setStaffLocation = guard(async (req, res) => {
  const { location } = req.body;
  if (location !== "") await needLocation(location, { store: true });
  const user = await User.findOneAndUpdate({ email: req.params.email.trim().toLowerCase() }, { $set: { location } }, { returnDocument: "after" });
  if (!user) throw fail(404, "User not found.");
  return res.json({ success: true, location: user.location });
});
