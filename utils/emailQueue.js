import EmailJob from "../models/EmailJob.js";
import EmailTemplate from "../models/EmailTemplate.js";
import Setting from "../models/Setting.js";
import { renderEmail } from "../emails/render.js";
import { TEMPLATES } from "../emails/templates.js";
import { deliver, mailEnabled } from "./mailTransport.js";
import { seal, unseal } from "./secrets.js";
import logger from "./logger.js";

export { mailEnabled };
export const MAX_ATTEMPTS = 6;
const LOCK_MS = 2 * 60000;
const KEEP_MS = 90 * 86400000;
const backoff = (attempts) => Math.min(60000 * 4 ** (attempts - 1), 6 * 3600000); // 1, 4, 16, 64 minutes, then about 4 hours

export async function brand() {
  const setting = await Setting.findOne({ key: "store" }).select("contactPhone contactEmail contactAddress").lean();
  return { name: "CAMX.lk", phone: setting?.contactPhone, email: setting?.contactEmail, address: setting?.contactAddress };
}

// Saves the message. With a `session` it commits or rolls back together with the change it announces.
export async function queueEmail({ to, template, data = {}, dedupeKey, reference = "", validHours = 72, session }) {
  if (!to || to.endsWith("@store.local") || !TEMPLATES[template]) return null;
  const override = await EmailTemplate.findOne({ key: template }).session(session || null).lean();
  if (override?.enabled === false && !TEMPLATES[template].locked) return null;
  const now = Date.now();
  const job = { to: to.trim().toLowerCase(), template, payload: seal("email", JSON.stringify(data)), reference, status: "pending", attempts: 0, nextAttemptAt: new Date(now), validUntil: new Date(now + validHours * 3600000), purgeAt: new Date(now + KEEP_MS) };
  let saved;
  if (dedupeKey) {
    const result = await EmailJob.updateOne({ dedupeKey }, { $setOnInsert: job }, { upsert: true, session });
    saved = result.upsertedCount > 0;
  } else { await EmailJob.create([job], { session }); saved = true; }
  if (saved && !session) wake();
  return saved;
}

// Announcing something must never fail the change itself when the message is sent on its own.
export const queueEmailSafely = (message) => queueEmail(message).catch((error) => { logger.error("Email could not be queued", error, { template: message.template }); return null; });

async function claim(now) {
  // A job left in "sending" belongs to a worker that stopped; its lock running out makes it available again.
  return EmailJob.findOneAndUpdate(
    { $or: [{ status: "pending", nextAttemptAt: { $lte: now } }, { status: "sending", lockedUntil: { $lte: now } }] },
    { $set: { status: "sending", lockedUntil: new Date(now.getTime() + LOCK_MS) }, $inc: { attempts: 1 } },
    { sort: { nextAttemptAt: 1 }, returnDocument: "after" },
  ).select("+payload");
}

async function process(job) {
  const mine = { _id: job._id, status: "sending", attempts: job.attempts };
  if (job.validUntil <= new Date()) return EmailJob.updateOne(mine, { $set: { status: "expired", payload: null, lastError: job.lastError || "Not delivered in time" } });
  try {
    const [override, shop] = await Promise.all([EmailTemplate.findOne({ key: job.template }).lean(), brand()]);
    const message = renderEmail(job.template, JSON.parse(unseal("email", job.payload)), override, shop);
    await deliver({ id: String(job._id), to: job.to, ...message });
    return await EmailJob.updateOne(mine, { $set: { status: "sent", subject: message.subject, sentAt: new Date(), payload: null, lastError: "", lockedUntil: null } });
  } catch (error) {
    const final = job.attempts >= MAX_ATTEMPTS;
    logger.error("Email delivery failed", error, { template: job.template, attempt: job.attempts, final });
    return EmailJob.updateOne(mine, { $set: { status: final ? "failed" : "pending", lastError: String(error.message).slice(0, 500), lockedUntil: null, nextAttemptAt: new Date(Date.now() + backoff(job.attempts)) } });
  }
}

export async function processEmails(limit = 50, now = () => new Date()) {
  let done = 0;
  while (done < limit) {
    const job = await claim(now());
    if (!job) break;
    await process(job);
    done += 1;
  }
  return done;
}

let timer;
let running = false;
async function tick() {
  if (running || !mailEnabled()) return;
  running = true;
  try { await processEmails(); } catch (error) { logger.error("Email worker failed", error); }
  finally { running = false; }
}
const wake = () => { if (timer) setImmediate(tick); };
export function startEmailWorker(everyMs = 10000) { timer ||= setInterval(tick, everyMs).unref(); setImmediate(tick); }
