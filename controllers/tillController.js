import CashierSession from "../models/CashierSession.js";
import Order from "../models/Order.js";
import Setting from "../models/Setting.js";
import { can } from "../middleware/auth.js";
import { parsePagination } from "../middleware/validate.js";
import { fail, guard } from "../utils/http.js";
import { listLocations, MAIN, needLocation } from "../utils/locations.js";
import { cents, netTotal } from "../utils/orderFinancials.js";
import { sanitizeText } from "../utils/xssSanitizer.js";

const expectedCents = (session) => session.openingCents + session.cashCents + session.inCents - session.outCents;
const shown = (session) => session && {
  _id: session._id, location: session.location || MAIN, cashierEmail: session.cashierEmail, status: session.status, openedAt: session.createdAt, closedAt: session.closedAt, closedBy: session.closedBy, sales: session.sales, note: session.note,
  opening: session.openingCents / 100, cash: session.cashCents / 100, card: session.cardCents / 100, cashIn: session.inCents / 100, cashOut: session.outCents / 100, expected: expectedCents(session) / 100,
  counted: session.countedCents === null ? null : session.countedCents / 100, difference: session.differenceCents === null ? null : session.differenceCents / 100,
  movements: session.movements.map((entry) => ({ type: entry.type, amount: entry.cents / 100, reason: entry.reason, at: entry.at })),
};
const mine = (req) => CashierSession.findOne({ cashierEmail: req.user.email.toLowerCase(), status: "open" });

export const currentSession = guard(async (req, res) => res.json({ session: shown(await mine(req)) }));
// A person who belongs to one branch can only open a till there.
export const openSession = guard(async (req, res) => {
  const home = req.user.location || "";
  const location = await needLocation(req.body.location || home || MAIN, { store: true });
  if (home && home !== location.code) throw fail(403, "You can only open a till at your own branch.");
  return res.status(201).json(shown(await CashierSession.create({ cashierEmail: req.user.email, location: location.code, openingCents: cents(req.body.openingCash, "Opening cash") })));
}, "Your till is already open.");
export const moveCash = guard(async (req, res) => {
  const { type } = req.body;
  const amount = cents(req.body.amount);
  const reason = typeof req.body.reason === "string" ? sanitizeText(req.body.reason).slice(0, 200) : "";
  if (!["in", "out"].includes(type) || !amount || !reason) throw fail(400, "Enter an amount and a reason.");
  const session = await CashierSession.findOneAndUpdate({ cashierEmail: req.user.email.toLowerCase(), status: "open" }, { $inc: { [`${type}Cents`]: amount }, $push: { movements: { type, cents: amount, reason, at: new Date() } } }, { returnDocument: "after" });
  if (!session) throw fail(409, "Open your till first.");
  return res.json(shown(session));
});
// The difference is worked out from the totals at the moment of closing; a sale running at the same time makes this try again.
export const closeSession = guard(async (req, res) => {
  const counted = cents(req.body.countedCash, "Counted cash");
  const other = Boolean(req.params.id);
  if (other && !can(req, "pos.manage")) throw fail(403, "Only a manager can close another till.");
  const session = await CashierSession.findOneAndUpdate(other ? { _id: req.params.id, status: "open" } : { cashierEmail: req.user.email.toLowerCase(), status: "open" }, [{ $set: {
    status: "closed", closedAt: "$$NOW", closedBy: { $literal: req.user.email }, countedCents: counted, note: { $literal: typeof req.body.note === "string" ? sanitizeText(req.body.note).slice(0, 500) : "" },
    differenceCents: { $subtract: [counted, { $subtract: [{ $add: ["$openingCents", "$cashCents", "$inCents"] }, "$outCents"] }] },
  } }], { returnDocument: "after", updatePipeline: true });
  if (!session) throw fail(409, "This till is not open.");
  return res.json(shown(session));
});
// Tills and sales from before there were branches belong to the main store.
const placeFilter = (location) => (typeof location === "string" && location ? { location: location === MAIN ? { $in: [MAIN, null] } : location } : {});
export const listSessions = guard(async (req, res) => {
  const { page, limit, skip } = parsePagination(req, 25, 100);
  const filter = placeFilter(req.query.location);
  const [entries, total] = await Promise.all([CashierSession.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit), CashierSession.countDocuments(filter)]);
  return res.json({ entries: entries.map(shown), page, total, totalPages: Math.ceil(total / limit) });
});
export const recentSales = guard(async (req, res) => {
  const session = await mine(req);
  return res.json(session ? await Order.find({ tillSession: session._id }).sort({ createdAt: -1 }).limit(30) : []);
});

export const report = guard(async (req, res) => {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(req.query.from) || !day.test(req.query.to)) throw fail(400, "Choose the first and last day.");
  const [from, to] = [new Date(`${req.query.from}T00:00:00+05:30`), new Date(`${req.query.to}T23:59:59.999+05:30`)];
  if (!(from <= to) || to - from > 370 * 86400000) throw fail(400, "Choose up to one year.");
  const sum = { sales: { $sum: 1 }, total: { $sum: netTotal }, discount: { $sum: "$discountGiven" } };
  const [result] = await Order.aggregate([{ $match: { ...placeFilter(req.query.location), tillSession: { $ne: null }, createdAt: { $gte: from, $lte: to }, status: { $ne: "cancelled" } } }, { $facet: {
    totals: [{ $group: { _id: null, ...sum } }],
    methods: [{ $group: { _id: "$paymentMethod", ...sum } }, { $sort: { total: -1 } }],
    locations: [{ $group: { _id: { $ifNull: ["$location", MAIN] }, ...sum } }, { $sort: { total: -1 } }],
    cashiers: [{ $group: { _id: "$userEmail", ...sum } }, { $sort: { total: -1 } }],
    days: [{ $group: { _id: { $dateToString: { date: "$createdAt", format: "%Y-%m-%d", timezone: "Asia/Colombo" } }, ...sum } }, { $sort: { _id: 1 } }],
    products: [{ $unwind: "$items" }, { $group: { _id: { id: "$items.productId", sku: "$items.variantSku" }, name: { $first: "$items.name" }, option: { $first: "$items.variantName" }, quantity: { $sum: "$items.quantity" }, total: { $sum: { $multiply: ["$items.quantity", "$items.unitPrice"] } } } }, { $sort: { quantity: -1 } }, { $limit: 20 }],
  } }]);
  const names = new Map((await listLocations()).map((entry) => [entry.code, entry.name]));
  return res.json({ ...result, locations: result.locations.map((row) => ({ ...row, name: names.get(row._id) || row._id })), totals: result.totals[0] || { sales: 0, total: 0, discount: 0 } });
});

export const RECEIPT = { width: 80, header: "187/B/1 Colombo – Horana Road\nBokundara, Piliyandala, Sri Lanka\nTel: +94 72 240 0123\ninfo@camx.lk · www.camx.lk", footer: "Please retain this receipt for your records.\nExchange within 7 days with receipt.\nNo exchange on opened items.", showBarcode: true };
const receiptOf = (setting) => ({ ...RECEIPT, ...Object.fromEntries(Object.entries(setting?.receipt || {}).filter(([, value]) => value !== undefined && value !== null)) });
export const readReceipt = guard(async (req, res) => res.json(receiptOf(await Setting.findOne({ key: "store" }).lean())));
export const saveReceipt = guard(async (req, res) => {
  const { width, header, footer, showBarcode } = req.body;
  if (![58, 80].includes(width) || [header, footer].some((value) => typeof value !== "string" || value.length > 600)) throw fail(400, "Check the receipt settings.");
  const setting = await Setting.findOneAndUpdate({ key: "store" }, { $set: { receipt: { width, header: header.split("\n").map(sanitizeText).join("\n"), footer: footer.split("\n").map(sanitizeText).join("\n"), showBarcode: showBarcode === true } } }, { upsert: true, returnDocument: "after", runValidators: true }).lean();
  return res.json(receiptOf(setting));
});
