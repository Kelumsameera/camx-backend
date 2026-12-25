import EmailJob from "../models/EmailJob.js";
import EmailTemplate from "../models/EmailTemplate.js";
import { renderEmail } from "../emails/render.js";
import { TEMPLATES } from "../emails/templates.js";
import { parsePagination } from "../middleware/validate.js";
import { brand, queueEmail } from "../utils/emailQueue.js";
import { checkTransport, mailMode } from "../utils/mailTransport.js";
import logger from "../utils/logger.js";

const guard = (work) => async (req, res) => {
  try { return await work(req, res); }
  catch (error) { logger.error("Email admin request failed", error); return res.status(500).json({ message: "Unable to complete this request." }); }
};
const SAMPLE = {
  name: "Nimal", code: "123456", minutes: 10, time: "1 Jan 2027, 10:30 (Sri Lanka time)", device: "Chrome on Windows", change: "Two-step verification was turned on", list: "Sample product: 2 left", refundAmount: "1,500.00", orderId: "ORD-SAMPLE", url: "https://example.com",
  number: "SAMPLE-1", subject: "Sample subject", message: "Sample message", product: "Sample product", status: "In progress",
  order: { orderId: "ORD-SAMPLE", items: [{ name: "Sample product", variantName: "White", quantity: 2, unitPrice: 1500 }], subtotal: 3000, discountGiven: 0, shipping: 400, total: 3400, courier: "", trackingNumber: "" },
};

export const listEmails = guard(async (req, res) => {
  const { page, limit, skip } = parsePagination(req, 50, 100);
  const filter = {};
  if (["pending", "sending", "sent", "failed", "expired", "cancelled"].includes(req.query.status)) filter.status = req.query.status;
  if (typeof req.query.q === "string" && req.query.q.trim()) { const pattern = new RegExp(req.query.q.trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); filter.$or = [{ to: pattern }, { reference: pattern }]; }
  const [entries, total, counts] = await Promise.all([EmailJob.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit), EmailJob.countDocuments(filter), EmailJob.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }])]);
  return res.json({ entries, page, total, totalPages: Math.ceil(total / limit), counts: Object.fromEntries(counts.map((row) => [row._id, row.count])), mode: mailMode() });
});

export const retryEmail = guard(async (req, res) => {
  const now = Date.now();
  const job = await EmailJob.findOneAndUpdate({ _id: req.params.id, status: { $in: ["failed", "pending"] }, validUntil: { $gt: new Date(now) } }, { $set: { status: "pending", attempts: 0, nextAttemptAt: new Date(now) } }, { returnDocument: "after" });
  return job ? res.json(job) : res.status(409).json({ message: "This email can no longer be sent again: it was delivered, cancelled or is out of date." });
});
export const cancelEmail = guard(async (req, res) => {
  const job = await EmailJob.findOneAndUpdate({ _id: req.params.id, status: { $in: ["failed", "pending"] } }, { $set: { status: "cancelled", payload: null } }, { returnDocument: "after" });
  return job ? res.json(job) : res.status(409).json({ message: "Only waiting or failed emails can be cancelled." });
});
export const sendTest = guard(async (req, res) => {
  await queueEmail({ to: req.user.email, template: "email_test", data: { time: new Date().toLocaleString("en-GB", { timeZone: "Asia/Colombo" }) }, validHours: 1 });
  return res.json({ success: true, message: `A test message to ${req.user.email} is queued.` });
});

export const checkMail = guard(async (req, res) => res.json(await checkTransport()));

export const listTemplates = guard(async (req, res) => {
  const saved = new Map((await EmailTemplate.find().lean()).map((item) => [item.key, item]));
  return res.json(Object.entries(TEMPLATES).map(([key, base]) => { const own = saved.get(key); return { key, group: base.group, label: base.label, locked: Boolean(base.locked), subject: own?.subject ?? base.subject, heading: own?.heading ?? base.heading, body: own?.body ?? base.body, enabled: own?.enabled !== false, customised: Boolean(own) }; }));
});

function readWording(req, res) {
  const base = Object.hasOwn(TEMPLATES, req.params.key) ? TEMPLATES[req.params.key] : null;
  if (!base) { res.status(404).json({ message: "Unknown template." }); return null; }
  const wording = {};
  for (const [field, max] of [["subject", 200], ["heading", 200], ["body", 5000]]) {
    const value = req.body[field];
    if (typeof value !== "string" || !value.trim() || value.length > max) { res.status(400).json({ message: `Enter the ${field} (up to ${max} characters).` }); return null; }
    wording[field] = value.trim();
  }
  const known = new Set((`${base.subject} ${base.heading} ${base.body}`.match(/\{\{\s*(\w+)\s*\}\}/g) || []).map((mark) => mark.replace(/[{}\s]/g, "")).concat(base.block === "order" ? ["name", "orderId"] : []));
  const unknown = (`${wording.subject} ${wording.heading} ${wording.body}`.match(/\{\{\s*(\w+)\s*\}\}/g) || []).map((mark) => mark.replace(/[{}\s]/g, "")).filter((name) => !known.has(name));
  if (unknown.length) { res.status(400).json({ message: `This message cannot fill in: ${[...new Set(unknown)].join(", ")}. Available: ${[...known].join(", ") || "none"}.` }); return null; }
  return { base, wording };
}
export const previewTemplate = guard(async (req, res) => {
  const read = readWording(req, res);
  return read && res.json(renderEmail(req.params.key, SAMPLE, read.wording, await brand()));
});
export const saveTemplate = guard(async (req, res) => {
  const read = readWording(req, res);
  if (!read) return undefined;
  if (read.base.locked && req.body.enabled === false) return res.status(400).json({ message: "Account protection messages cannot be switched off." });
  return res.json(await EmailTemplate.findOneAndUpdate({ key: req.params.key }, { $set: { ...read.wording, enabled: req.body.enabled !== false, updatedBy: req.user.email } }, { upsert: true, returnDocument: "after", runValidators: true }));
});
export const resetTemplate = guard(async (req, res) => { await EmailTemplate.deleteOne({ key: req.params.key }); return res.json({ success: true }); });
