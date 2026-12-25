import mongoose from "mongoose";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import SerialNumber from "../models/SerialNumber.js";
import Setting from "../models/Setting.js";
import Ticket, { RESOLUTIONS, RETURN_REASONS, TICKET_STATUS, TICKET_TYPES } from "../models/Ticket.js";
import User from "../models/User.js";
import { can } from "../middleware/auth.js";
import { isValidEmail, parsePagination } from "../middleware/validate.js";
import { STAFF_ROLES, roleAllows } from "../config/permissions.js";
import { queueEmail } from "../utils/emailQueue.js";
import { fail, guard, newNumber } from "../utils/http.js";
import { alertAddress, orderEmail, storeUrl } from "../utils/mailer.js";
import { MAIN, needLocation } from "../utils/locations.js";
import { restockItems, returnOrderTransaction } from "../utils/orderTransactions.js";
import { hmac, safeEqual } from "../utils/secrets.js";
import { monthsLater, readSerials, sellSerials } from "../utils/serials.js";
import { changeStock } from "../utils/stock.js";
import { deleteFile, saveFile, sendFile } from "../utils/ticketFiles.js";
import { sanitizeText } from "../utils/xssSanitizer.js";

const plain = (value, max) => (typeof value === "string" ? value.split("\n").map((line) => sanitizeText(line)).join("\n").trim().slice(0, max) : "");
const keyFor = (number) => hmac("ticket-link", number).slice(0, 40);
const linkFor = (ticket) => storeUrl(`/support/${ticket.number}?key=${keyFor(ticket.number)}`);
const isClaim = (ticket) => ["return", "warranty"].includes(ticket.type);
const deliveredAt = (order) => order.statusHistory?.findLast((entry) => ["delivered", "COMPLETED"].includes(entry.status))?.at || order.createdAt;

const summary = (ticket) => ({ number: ticket.number, type: ticket.type, status: ticket.status, priority: ticket.priority, assignedTo: ticket.assignedTo, customer: ticket.customer, subject: ticket.subject, orderId: ticket.orderId, item: ticket.item?.productId ? ticket.item : null, items: ticket.items?.length ? ticket.items : null, claim: isClaim(ticket) ? ticket.claim : null, createdAt: ticket.createdAt, lastMessageAt: ticket.lastMessageAt });
// Customers never see internal notes, staff addresses or who a ticket is assigned to.
const forCustomer = (ticket) => {
  const { assignedTo, priority, claim, ...rest } = summary(ticket);
  return { ...rest, claim: claim && { ...(claim.toObject?.() || claim), replacement: claim.replacement?.serial ? { serial: claim.replacement.serial } : undefined }, messages: ticket.messages.filter((message) => !message.internal).map(({ _id, from, author, body, at, files }) => ({ _id, from, author: from === "staff" ? "CAMX.lk" : author, body, at, files })) };
};
const forStaff = (ticket) => ({ ...summary(ticket), messages: ticket.messages, history: ticket.history });

function mail(ticket, template, data = {}, session) {
  return queueEmail({ to: ticket.customer.email, template, reference: ticket.number, data: { name: ticket.customer.name, number: ticket.number, subject: ticket.subject, url: linkFor(ticket), ...data }, session });
}
// Applies one change with its message. A ticket changed by two people at once is retried, so nothing is overwritten.
async function change(filter, work) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      let result;
      await mongoose.connection.transaction(async (session) => {
        const ticket = await Ticket.findOne(filter).session(session);
        if (!ticket) throw fail(404, "Ticket not found.");
        await work(ticket, session);
        await ticket.save({ session });
        result = ticket;
      });
      return result;
    } catch (error) { if (error.name !== "VersionError" || attempt >= 3) throw error; }
  }
}

function warrantyOf(order, item, unit) {
  const until = unit?.warrantyUntil || (item?.warrantyMonths ? monthsLater(deliveredAt(order), item.warrantyMonths) : null);
  return { warranty: until ? (until > new Date() ? "valid" : "ended") : "unknown", warrantyUntil: until };
}

export async function openTicket({ type, subject, message, customer, userEmail = null, order = null, item = null, serial = "", quantity = 1, items, reason, unit = null, session, announce = true }) {
  const number = newNumber("T");
  const [ticket] = await Ticket.create([{
    number, type, subject, customer, userEmail, orderId: order?.orderId || null, ...(items ? { items } : {}),
    ...(item || serial ? { item: { productId: item?.productId || unit?.productId || "", variantSku: item?.variantSku || "", name: item?.name || unit?.productName || "", serial, quantity } } : {}),
    ...(["return", "warranty"].includes(type) ? { claim: { stage: "requested", reason, ...(type === "warranty" ? warrantyOf(order, item, unit) : {}) } } : {}),
    messages: [{ from: "customer", author: customer.name, body: message }], history: [{ event: "Opened", actorEmail: customer.email }],
  }], { session });
  if (announce) await mail(ticket, "ticket_received", {}, session);
  if (alertAddress()) await queueEmail({ to: alertAddress(), template: "ticket_new", reference: number, data: { number, subject, name: customer.name, type, url: storeUrl(`/admin/support/${number}`) }, session });
  return ticket;
}

export const createTicket = guard(async (req, res) => {
  const { type } = req.body;
  if (!TICKET_TYPES.includes(type)) throw fail(400, "Choose what you need help with.");
  const email = (req.user?.email || String(req.body.email || "")).trim().toLowerCase();
  const customer = { name: plain(req.body.name, 100) || [req.user?.firstName, req.user?.lastName].filter(Boolean).join(" "), email, phone: plain(req.body.phone, 20) };
  const message = plain(req.body.message, 5000);
  if (!isValidEmail(email) || email.length > 254 || !customer.name) throw fail(400, "Enter your name and a valid email address.");
  if (message.length < 10) throw fail(400, "Describe the problem in a few words.");
  const orderId = plain(req.body.orderId, 60);
  const serial = plain(req.body.serial, 80).toUpperCase();
  if (serial && !/^[\w\-./ ]+$/.test(serial)) throw fail(400, "That serial number is not valid.");
  // The order has to belong to the person asking; the answer is the same whether it exists or not.
  const order = orderId ? await Order.findOne({ orderId, ...(req.user ? { $or: [{ userEmail: email }, { email }] } : { email }) }) : null;
  if (orderId && !order) throw fail(400, "No order matches that number and email address.");
  if (type === "return") throw fail(400, "Open the order and choose “Request a return”.");
  const item = order && req.body.productId ? order.items.find((entry) => entry.productId === req.body.productId && (entry.variantSku || "") === (req.body.variantSku || "")) : null;
  if (order && req.body.productId && !item) throw fail(400, "That product is not in this order.");
  const unit = serial ? await SerialNumber.findOne({ serial, ...(item ? { productId: item.productId } : {}) }) : null;
  if (type === "warranty") {
    if (!item && !serial) throw fail(400, "Give the order and product, or the serial number.");
    if (!["defective", "damaged", "not_as_described", "other"].includes(req.body.reason)) throw fail(400, "Choose what is wrong.");
    if (item && !["delivered", "COMPLETED", "fulfilled"].includes(order.status)) throw fail(409, "A warranty claim can be made after the order was delivered.");
  }
  const ticket = await openTicket({ type, subject: plain(req.body.subject, 200) || ({ warranty: `Warranty claim: ${item?.name || serial}`, order: `Order ${orderId}` })[type] || "Question", message, customer, userEmail: req.user?.email?.toLowerCase() || null, order, item, serial, reason: req.body.reason, unit });
  return res.status(201).json({ ...forCustomer(ticket), key: keyFor(ticket.number) });
});

async function allowed(req) {
  const ticket = await Ticket.findOne({ number: req.params.number });
  const staff = can(req, "support");
  const own = ticket && ((req.user && ticket.userEmail === req.user.email.toLowerCase()) || (typeof req.query.key === "string" && safeEqual(req.query.key, keyFor(ticket.number))));
  if (!ticket || !(staff || own)) throw fail(404, "Ticket not found.");
  // Staff who open a customer's link still act as staff, so a reply is never sent in the customer's name.
  return { ticket, staff };
}
export const readTicket = guard(async (req, res) => { const { ticket, staff } = await allowed(req); return res.json(staff ? forStaff(ticket) : forCustomer(ticket)); });
export const myTickets = guard(async (req, res) => res.json((await Ticket.find({ userEmail: req.user.email.toLowerCase() }).sort({ lastMessageAt: -1 }).limit(100)).map(forCustomer).map(({ messages, ...rest }) => rest)));

export const reply = guard(async (req, res) => {
  const { staff } = await allowed(req);
  const body = plain(req.body.message, 5000);
  if (!body) throw fail(400, "Write a message.");
  const internal = staff && req.body.internal === true;
  const ticket = await change({ number: req.params.number }, async (entry, session) => {
    if (entry.status === "closed" && !internal) throw fail(409, "This ticket is closed. Please open a new one.");
    if (entry.messages.length >= 500) throw fail(409, "This ticket is full. Please open a new one.");
    entry.messages.push({ from: staff ? "staff" : "customer", author: staff ? req.user.email : entry.customer.name, internal, body });
    if (!internal) { entry.lastMessageAt = new Date(); entry.status = staff ? "waiting" : "open"; }
    if (staff && !internal) { entry.assignedTo ||= req.user.email; await mail(entry, "ticket_reply", { message: body }, session); }
  });
  return res.status(201).json(staff ? forStaff(ticket) : forCustomer(ticket));
});

// Files belong to the newest message of the person sending them.
export const attach = guard(async (req, res) => {
  const { ticket: current, staff } = await allowed(req);
  const from = staff ? "staff" : "customer";
  if (current.status === "closed") throw fail(409, "This ticket is closed.");
  if (current.messages.findLast((message) => message.from === from)?.files.length >= 5 || current.messages.reduce((sum, message) => sum + message.files.length, 0) >= 40) throw fail(409, "No more files can be added.");
  let name = "file";
  try { name = decodeURIComponent(req.get("x-file-name") || "file"); } catch { /* A broken name is not worth refusing the file. */ }
  const file = await saveFile(req.body, name, current.number);
  try {
    const ticket = await change({ number: current.number }, async (entry) => {
      const message = entry.messages.findLast((item) => item.from === from);
      if (!message || message.files.length >= 5) throw fail(409, "A message can have five files.");
      message.files.push(file);
    });
    return res.status(201).json(staff ? forStaff(ticket) : forCustomer(ticket));
  } catch (error) { await deleteFile(file.id); throw error; }
});
export const download = guard(async (req, res) => {
  const { ticket, staff } = await allowed(req);
  const file = ticket.messages.filter((message) => staff || !message.internal).flatMap((message) => message.files).find((entry) => String(entry.id) === req.params.fileId);
  if (!file) throw fail(404, "File not found.");
  return sendFile(res, file);
});
export const resolveOwn = guard(async (req, res) => {
  await allowed(req);
  const ticket = await change({ number: req.params.number }, async (entry) => {
    if (["resolved", "closed"].includes(entry.status)) return;
    entry.status = "resolved";
    entry.history.push({ event: "Marked as solved by the customer", actorEmail: entry.customer.email });
  });
  return res.json(forCustomer(ticket));
});

export const listTickets = guard(async (req, res) => {
  const { page, limit, skip } = parsePagination(req, 25, 100);
  const { status, type, q, mine } = req.query;
  const filter = { ...(TICKET_STATUS.includes(status) ? { status } : {}), ...(TICKET_TYPES.includes(type) ? { type } : {}), ...(mine === "true" ? { assignedTo: req.user.email } : {}) };
  if (typeof q === "string" && q.trim()) { const pattern = new RegExp(q.trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); filter.$or = ["number", "customer.email", "customer.name", "subject", "orderId", "claim.rma", "item.serial"].map((field) => ({ [field]: pattern })); }
  const [entries, total, counts] = await Promise.all([Ticket.find(filter).select("-messages").sort(status === "open" ? { priority: 1, lastMessageAt: 1, _id: 1 } : { lastMessageAt: -1, _id: -1 }).skip(skip).limit(limit), Ticket.countDocuments(filter), Ticket.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }])]);
  return res.json({ entries: entries.map(summary), counts: Object.fromEntries(counts.map((row) => [row._id, row.count])), page, total, totalPages: Math.ceil(total / limit) });
});
export const listAgents = guard(async (req, res) => res.json(await User.find({ role: { $in: STAFF_ROLES.filter((role) => roleAllows(role, "support")) }, isBlocked: { $ne: true } }).distinct("email")));
export const updateTicket = guard(async (req, res) => {
  const { status, priority, assignedTo } = req.body;
  if (assignedTo) { const agent = await User.findOne({ email: String(assignedTo) }); if (!agent || !roleAllows(agent.role, "support")) throw fail(400, "Choose someone who works on support."); }
  const ticket = await change({ number: req.params.number }, async (entry, session) => {
    const log = (event) => entry.history.push({ event, actorEmail: req.user.email });
    if (TICKET_STATUS.includes(status) && status !== entry.status) {
      entry.status = status; log(`Status: ${status}`);
      if (status === "resolved") await mail(entry, "ticket_resolved", {}, session);
    }
    if (["normal", "high"].includes(priority) && priority !== entry.priority) { entry.priority = priority; log(`Priority: ${priority}`); }
    if (assignedTo !== undefined && (assignedTo || null) !== entry.assignedTo) { entry.assignedTo = assignedTo || null; log(assignedTo ? `Assigned to ${assignedTo}` : "Unassigned"); }
  });
  return res.json(forStaff(ticket));
});

// A replacement from our own shelves leaves stock and carries on with the warranty of the unit it replaces.
async function handOver(ticket, { location = MAIN, serial = "" }, actorEmail, session) {
  const { productId, variantSku = "", name } = ticket.item || {};
  const product = productId ? await Product.findOne({ productId }).session(session) : null;
  if (!product) throw fail(400, "This claim names no product of ours, so nothing can be taken from stock.");
  const place = await needLocation(location);
  const serials = readSerials(serial ? [serial] : []);
  if (product.trackSerials && !serials.length) throw fail(400, "Enter the serial number of the replacement.");
  const { parts } = await changeStock({ productId, variantSku, change: -1, location: place.code, reason: "warranty", session, actorEmail, reference: ticket.number, orderId: ticket.orderId });
  await sellSerials({ serials, item: { productId, variantSku, name, locations: parts }, orderId: ticket.orderId || ticket.number, session, actorEmail });
  if (serials.length) await SerialNumber.updateOne({ productId, serial: serials[0] }, { $set: { warrantyUntil: ticket.claim.warrantyUntil } }, { session });
  if (ticket.item.serial) await SerialNumber.updateOne({ productId, serial: ticket.item.serial, status: "sold" }, { $set: { status: "faulty", location: place.code }, $push: { history: { status: "faulty", reference: ticket.number, actorEmail, at: new Date() } } }, { session });
  ticket.claim.replacement = { serial: serials[0] || "", location: place.code };
}

// Answers staff send often, kept in one place so everyone gives the same one.
export const readReplies = guard(async (req, res) => res.json((await Setting.findOne({ key: "store" }).select("supportReplies").lean())?.supportReplies || []));
export const saveReplies = guard(async (req, res) => {
  if (!Array.isArray(req.body.replies) || req.body.replies.length > 50) throw fail(400, "Up to 50 answers can be saved.");
  const supportReplies = req.body.replies.map((entry) => ({ title: plain(entry?.title, 80), body: plain(entry?.body, 5000) }));
  if (supportReplies.some((entry) => !entry.title || !entry.body)) throw fail(400, "Every answer needs a title and a text.");
  await Setting.updateOne({ key: "store" }, { $set: { supportReplies } }, { upsert: true });
  return res.json(supportReplies);
});

const NEXT = { requested: ["approved", "rejected"], approved: ["received", "rejected"], received: ["supplier", "done"], supplier: ["done"] };
// Moves a return or warranty claim one step on and tells the customer.
export const moveClaim = guard(async (req, res) => {
  const { stage, resolution = "", restock = false, replacement } = req.body;
  const note = plain(req.body.note, 2000);
  if (["approved", "rejected"].includes(stage) && !can(req, "orders")) throw fail(403, "A manager has to decide on claims.");
  if (["approved", "rejected"].includes(stage) && note.length < 5) throw fail(400, stage === "approved" ? "Tell the customer how to send the item back." : "Tell the customer why.");
  if (replacement && !can(req, "inventory")) throw fail(403, "A manager has to take the replacement out of stock.");
  if (stage === "done" && (!resolution || !RESOLUTIONS.includes(resolution))) throw fail(400, "Choose how it was solved.");
  let previous;
  const ticket = await change({ number: req.params.number }, async (entry, session) => {
    if (!isClaim(entry) || !NEXT[entry.claim.stage]?.includes(stage)) throw fail(409, "This claim cannot move to that step. Refresh the page.");
    previous = entry.claim.stage;
    entry.claim.stage = stage;
    if (stage === "approved") entry.claim.rma = newNumber("RMA");
    if (stage === "done") entry.claim.resolution = resolution;
    if (stage === "done" && resolution === "replaced" && replacement) await handOver(entry, replacement, req.user.email, session);
    // Part of an order: only those items go back, and the order itself stays delivered.
    if (stage === "received" && entry.items?.length && restock === true) {
      const order = await Order.findOne({ orderId: entry.orderId }).session(session);
      if (!order) throw fail(404, "The order was not found.");
      await restockItems(order, entry.items.map(({ productId, variantSku, quantity }) => ({ productId, variantSku, quantity })), session, req.user.email, "returned");
      await order.save({ session });
    }
    if (["done", "rejected"].includes(stage)) entry.status = "resolved";
    else entry.status = stage === "approved" ? "waiting" : "open";
    entry.assignedTo ||= req.user.email;
    entry.history.push({ event: `Claim: ${stage}${resolution ? `, ${resolution}` : ""}`, actorEmail: req.user.email });
    if (note) { entry.messages.push({ from: "staff", author: req.user.email, body: note }); entry.lastMessageAt = new Date(); }
    if (entry.type === "return" && ["approved", "rejected"].includes(stage)) await Order.updateOne({ orderId: entry.orderId, "returnRequest.status": { $in: ["Requested", "Approved"] } }, { $set: { "returnRequest.status": stage === "approved" ? "Approved" : "Rejected", "returnRequest.resolvedAt": new Date() } }, { session });
    await mail(entry, `claim_${stage}`, { note: note || "-", rma: entry.claim.rma || "", resolution: { repaired: "It was repaired.", replaced: "It was replaced.", refunded: "The money is being refunded.", returned_unrepaired: "It was sent back without a repair." }[resolution] || "" }, session);
  });
  // Receiving a returned order also moves the order itself, with its stock.
  if (ticket.type === "return" && !ticket.items?.length && stage === "received" && (await Order.findOne({ orderId: ticket.orderId }))?.status === "delivered") {
    try { await returnOrderTransaction(ticket.orderId, req.user.email, { note: ticket.claim.rma, restock: restock === true }); }
    catch (error) { await Ticket.updateOne({ _id: ticket._id, "claim.stage": "received" }, { $set: { "claim.stage": previous } }); throw error; }
  }
  return res.json(forStaff(ticket));
});

// Used by the order page: the request, the ticket and its messages are saved together or not at all.
export async function openReturn(order, reason, message, user, session, items) {
  await openTicket({ type: "return", subject: `Return of order ${order.orderId}`, message, customer: { name: order.name, email: order.email, phone: order.phone }, userEmail: user.email.toLowerCase(), order, items, reason, session, announce: false });
  await queueEmail({ ...orderEmail(order, "return_requested"), session });
}
export const rejectReturnTicket = (orderId, actorEmail) => Ticket.updateMany({ orderId, type: "return", "claim.stage": { $in: ["requested", "approved"] } }, { $set: { "claim.stage": "rejected", status: "resolved" }, $push: { history: { event: "Claim: rejected", actorEmail, at: new Date() } } });

// Used when an account is deleted. Claims stay as bare records of what happened to the goods; everything personal goes.
export async function eraseTickets(email) {
  const tickets = await Ticket.find({ userEmail: email.toLowerCase() });
  for (const ticket of tickets) {
    for (const file of ticket.messages.flatMap((message) => message.files)) await deleteFile(file.id);
    if (isClaim(ticket)) await Ticket.updateOne({ _id: ticket._id }, { $set: { userEmail: null, customer: { name: "Deleted account", email: "deleted@store.local" }, messages: [], status: "closed", history: [] } });
    else await ticket.deleteOne();
  }
}
