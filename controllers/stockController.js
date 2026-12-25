import mongoose from "mongoose";
import GoodsReceipt from "../models/GoodsReceipt.js";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import PurchaseOrder from "../models/PurchaseOrder.js";
import SerialNumber from "../models/SerialNumber.js";
import StockTransfer from "../models/StockTransfer.js";
import StockAdjustment from "../models/StockAdjustment.js";
import Supplier from "../models/Supplier.js";
import { parsePagination } from "../middleware/validate.js";
import { fail, guard, inTransaction, newNumber } from "../utils/http.js";
import { cents } from "../utils/orderFinancials.js";
import { addSerials, readSerials, sellSerials, setSerialStatus } from "../utils/serials.js";
import { needLocation } from "../utils/locations.js";
import { describeProduct, moveStock } from "../utils/stock.js";
import { sanitizeText } from "../utils/xssSanitizer.js";

const text = (value, max = 500) => (typeof value === "string" ? sanitizeText(value).slice(0, max) : "");
const paged = (Model, filterOf, shape = (query) => query) => guard(async (req, res) => {
  const { page, limit, skip } = parsePagination(req, 25, 100);
  const filter = filterOf(req.query);
  const [entries, total] = await Promise.all([shape(Model.find(filter)).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit), Model.countDocuments(filter)]);
  return res.json({ entries, page, total, totalPages: Math.ceil(total / limit) });
});
const byStatus = (query) => (typeof query.status === "string" && query.status ? { status: query.status } : {});

const readSupplier = (body) => ({ name: text(body.name, 150), contact: text(body.contact, 100), phone: text(body.phone, 30), email: text(body.email, 254), address: text(body.address, 300), notes: text(body.notes, 1000), active: body.active !== false });
export const listSuppliers = guard(async (req, res) => res.json(await Supplier.find().sort({ name: 1 })));
export const createSupplier = guard(async (req, res) => res.status(201).json(await Supplier.create(readSupplier(req.body))), "A supplier with that name already exists.");
export const updateSupplier = guard(async (req, res) => {
  const supplier = await Supplier.findByIdAndUpdate(req.params.id, { $set: readSupplier(req.body) }, { returnDocument: "after", runValidators: true });
  if (!supplier) throw fail(404, "Supplier not found.");
  return res.json(supplier);
}, "A supplier with that name already exists.");

async function readPurchase(body) {
  const supplier = mongoose.isValidObjectId(body.supplier) ? await Supplier.findById(body.supplier) : null;
  if (!supplier) throw fail(400, "Choose a supplier.");
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 200) throw fail(400, "Add 1 to 200 products.");
  const items = [];
  for (const item of body.items) {
    if (!Number.isSafeInteger(item?.quantity) || item.quantity < 1 || item.quantity > 100000) throw fail(400, "Enter a whole number for every quantity.");
    items.push({ ...await describeProduct(item), quantity: item.quantity, unitCost: cents(item.unitCost, "Unit cost") / 100 });
  }
  if (new Set(items.map((item) => `${item.productId}|${item.variantSku}`)).size !== items.length) throw fail(400, "A product is listed twice.");
  const expectedAt = body.expectedAt ? new Date(body.expectedAt) : null;
  if (expectedAt && Number.isNaN(expectedAt.getTime())) throw fail(400, "Choose a valid date.");
  return { supplier: supplier._id, supplierName: supplier.name, items, expectedAt, notes: text(body.notes, 1000) };
}
export const listPurchases = paged(PurchaseOrder, byStatus);
export const readPurchaseOrder = guard(async (req, res) => {
  const order = await PurchaseOrder.findOne({ number: req.params.number });
  if (!order) throw fail(404, "Purchase order not found.");
  const tracked = await Product.find({ productId: { $in: order.items.map((item) => item.productId) }, trackSerials: true }).distinct("productId");
  return res.json({ ...order.toObject(), tracked, receipts: await GoodsReceipt.find({ purchaseOrder: order._id }).sort({ createdAt: -1 }) });
});
export const createPurchase = guard(async (req, res) => res.status(201).json(await PurchaseOrder.create({ ...await readPurchase(req.body), number: newNumber("PO"), createdBy: req.user.email })));
export const updatePurchase = guard(async (req, res) => {
  const order = await PurchaseOrder.findOneAndUpdate({ number: req.params.number, status: "draft" }, { $set: await readPurchase(req.body) }, { returnDocument: "after", runValidators: true });
  if (!order) throw fail(409, "Only a draft can be changed.");
  return res.json(order);
});
export const movePurchase = guard(async (req, res) => {
  const from = { ordered: ["draft"], cancelled: ["draft", "ordered", "partial"] }[req.body.status];
  if (!from) throw fail(400, "Unknown status.");
  const order = await PurchaseOrder.findOneAndUpdate({ number: req.params.number, status: { $in: from } }, { $set: { status: req.body.status } }, { returnDocument: "after" });
  if (!order) throw fail(409, "This purchase order was changed. Refresh the page.");
  return res.json(order);
});

export const receiveGoods = guard(async (req, res) => {
  const { key } = req.body;
  if (typeof key !== "string" || !/^[\w-]{8,100}$/.test(key)) throw fail(400, "A valid key is required.");
  const earlier = await GoodsReceipt.findOne({ key });
  if (earlier) return res.json(earlier);
  const lines = (Array.isArray(req.body.items) ? req.body.items : []).filter((line) => line?.quantity);
  if (!lines.length) throw fail(400, "Enter what arrived.");
  const { code: location } = await needLocation(req.body.location);
  const receipt = await inTransaction(async (session) => {
    const order = await PurchaseOrder.findOne({ number: req.params.number }).session(session);
    if (!order) throw fail(404, "Purchase order not found.");
    if (!["ordered", "partial"].includes(order.status)) throw fail(409, "Goods can only be received for a placed purchase order.");
    const number = newNumber("GRN");
    const items = [];
    for (const line of lines) {
      const item = order.items.find((entry) => entry.productId === line.productId && entry.variantSku === (line.variantSku || ""));
      if (!item) throw fail(400, "A product is not on this purchase order.");
      if (!Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > item.quantity - item.received) throw fail(409, `${item.name}: at most ${item.quantity - item.received} can still be received.`);
      const unitCost = line.unitCost === undefined ? item.unitCost : cents(line.unitCost, "Unit cost") / 100;
      const serials = readSerials(line.serials);
      const product = await moveStock({ productId: item.productId, variantSku: item.variantSku, change: line.quantity, location, reason: "received", session, actorEmail: req.user.email, reference: number, unitCost });
      if ((product.trackSerials || serials.length) && serials.length !== line.quantity) throw fail(400, `${item.name}: enter ${line.quantity} serial numbers.`);
      await addSerials({ serials, product, variantSku: item.variantSku, receipt: number, location, session, actorEmail: req.user.email });
      // Average cost of everything on hand, so valuation follows what was really paid.
      const before = product.stock - line.quantity;
      const { costPrice: earlierCost } = await Product.findOne({ productId: item.productId }).select("+costPrice").session(session).lean();
      const costPrice = Math.round((((earlierCost ?? unitCost) * before + unitCost * line.quantity) / product.stock) * 100) / 100;
      await Product.updateOne({ productId: item.productId }, { $set: { costPrice } }, { session });
      item.received += line.quantity;
      items.push({ productId: item.productId, variantSku: item.variantSku, name: item.name, quantity: line.quantity, unitCost, serials });
    }
    order.status = order.items.every((item) => item.received >= item.quantity) ? "received" : "partial";
    await order.save({ session });
    const [saved] = await GoodsReceipt.create([{ number, key, purchaseOrder: order._id, orderNumber: order.number, supplierName: order.supplierName, items, location, supplierInvoice: text(req.body.supplierInvoice, 100), note: text(req.body.note, 1000), receivedBy: req.user.email }], { session });
    return saved;
  });
  return res.status(201).json(receipt);
}, "These goods were already received.");

export const listAdjustments = paged(StockAdjustment, byStatus);
export const createAdjustment = guard(async (req, res) => {
  const { type, change } = req.body;
  if (!["correction", "damaged", "returned", "supplier_return"].includes(type)) throw fail(400, "Choose what happened.");
  if (!Number.isSafeInteger(change) || change === 0 || Math.abs(change) > 100000) throw fail(400, "Enter a whole number of items.");
  if ((["damaged", "supplier_return"].includes(type) && change > 0) || (type === "returned" && change < 0)) throw fail(400, "The number does not fit what happened.");
  const serials = readSerials(req.body.serials);
  if (serials.length && serials.length !== Math.abs(change)) throw fail(400, `Enter ${Math.abs(change)} serial numbers or none.`);
  const { code: location } = await needLocation(req.body.location);
  return res.status(201).json(await StockAdjustment.create({ location, number: newNumber("ADJ"), type, ...await describeProduct(req.body), change, serials, reason: text(req.body.reason), requestedBy: req.user.email }));
});
// Stock only moves when someone approves it. Except for an admin, that has to be a second person.
export const decideAdjustment = (approve) => guard(async (req, res) => {
  const adjustment = await inTransaction(async (session) => {
    const entry = await StockAdjustment.findOne({ number: req.params.number }).session(session);
    if (!entry) throw fail(404, "Adjustment not found.");
    if (approve && entry.requestedBy === req.user.email && req.user.role !== "admin") throw fail(403, "Someone else has to approve your own adjustment.");
    const claimed = await StockAdjustment.findOneAndUpdate({ _id: entry._id, status: "pending" }, { $set: { status: approve ? "approved" : "rejected", decidedBy: req.user.email, decidedAt: new Date() } }, { session, returnDocument: "after" });
    if (!claimed) throw fail(409, "This adjustment was already decided.");
    if (approve) {
      const reason = entry.type === "correction" ? "adjustment" : entry.type;
      const product = await moveStock({ productId: entry.productId, variantSku: entry.variantSku, change: entry.change, location: entry.location, reason, session, actorEmail: req.user.email, reference: entry.number, note: entry.reason });
      if (entry.serials.length && entry.change > 0) await addSerials({ serials: entry.serials, product, variantSku: entry.variantSku, receipt: entry.number, location: entry.location, session, actorEmail: req.user.email });
      else if (entry.serials.length) {
        const updated = await setSerialStatus(entry.productId, entry.serials, entry.type === "supplier_return" ? "supplier" : "faulty", entry.number, req.user.email, session, entry.location);
        if (updated.modifiedCount !== entry.serials.length) throw fail(409, "One of the serial numbers is not in stock.");
      }
    }
    return claimed;
  });
  return res.json(adjustment);
});

export const listSerials = paged(SerialNumber, (query) => {
  const q = typeof query.q === "string" ? query.q.trim().slice(0, 80) : "";
  return { ...byStatus(query), ...(q ? { $or: [{ serial: { $regex: `^${q.toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` } }, { orderId: q }, { productId: q }] } : {}) };
});
// Online orders get their serial numbers when they are packed.
export const assignSerials = guard(async (req, res) => {
  const serials = readSerials(req.body.serials);
  if (!serials.length) throw fail(400, "Enter the serial numbers.");
  const order = await inTransaction(async (session) => {
    const found = await Order.findOne({ orderId: req.params.orderId }).session(session);
    const item = found?.items.find((entry) => entry.productId === req.body.productId && (entry.variantSku || "") === (req.body.variantSku || ""));
    if (!item) throw fail(404, "Order item not found.");
    if (!["confirmed", "processing", "packed", "shipped", "delivered", "COMPLETED", "fulfilled"].includes(found.status)) throw fail(409, "Confirm the order first.");
    if ((item.serials?.length || 0) + serials.length > item.quantity) throw fail(400, `This line needs ${item.quantity} serial numbers.`);
    await sellSerials({ serials, item, orderId: found.orderId, session, actorEmail: req.user.email });
    item.serials = [...(item.serials || []), ...serials];
    return found.save({ session });
  });
  return res.json({ success: true, items: order.items });
}, "A serial number is already registered.");

export const valuation = guard(async (req, res) => {
  const [row] = await Product.aggregate([{ $match: { stock: { $gt: 0 } } }, { $group: {
    _id: null, products: { $sum: 1 }, units: { $sum: "$stock" }, cost: { $sum: { $multiply: ["$stock", { $ifNull: ["$costPrice", 0] }] } },
    withoutCost: { $sum: { $cond: [{ $gt: [{ $ifNull: ["$costPrice", 0] }, 0] }, 0, 1] } },
    retail: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ["$variants", []] } }, 0] }, { $sum: { $map: { input: "$variants", in: { $multiply: ["$$this.stock", "$$this.price"] } } } }, { $multiply: ["$stock", "$price"] }] } },
  } }]);
  const { _id, ...totals } = row || { products: 0, units: 0, cost: 0, withoutCost: 0, retail: 0 };
  const [moving] = await StockTransfer.aggregate([{ $match: { status: "sent" } }, { $unwind: "$items" }, { $group: { _id: null, units: { $sum: "$items.quantity" }, cost: { $sum: { $multiply: ["$items.quantity", { $ifNull: ["$items.unitCost", 0] }] } } } }]);
  return res.json({ ...totals, inTransit: { units: moving?.units || 0, cost: Math.round((moving?.cost || 0) * 100) / 100 }, cost: Math.round(totals.cost * 100) / 100, retail: Math.round(totals.retail * 100) / 100 });
});

// An in-store EAN-13 (prefix 20 is reserved for use inside a shop) for a product that has no barcode of its own.
export const giveBarcode = guard(async (req, res) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const digits = `20${String(Math.floor(Math.random() * 1e10)).padStart(10, "0")}`;
    const sum = [...digits].reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1), 0);
    const barcode = digits + ((10 - (sum % 10)) % 10);
    if (await Product.exists({ barcode })) continue;
    const product = await Product.findOneAndUpdate({ productId: req.params.productId, $or: [{ barcode: { $in: ["", null] } }, { barcode: { $exists: false } }] }, { $set: { barcode } }, { returnDocument: "after" });
    if (!product) throw fail(409, "This product already has a barcode.");
    return res.json({ barcode });
  }
  throw fail(503, "Unable to create a barcode. Try again.");
});
