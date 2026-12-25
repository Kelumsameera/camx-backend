import mongoose from "mongoose";
import ContentEntry from "../models/ContentEntry.js";
import ContentRevision from "../models/ContentRevision.js";
import MediaAsset from "../models/MediaAsset.js";
import Product from "../models/Product.js";
import { parsePagination } from "../middleware/validate.js";
import { cleanContent, CONTENT_KEYS, ContentError, visibleContent } from "../utils/contentSchema.js";
import { hmac, safeEqual } from "../utils/secrets.js";
import { sanitizeText } from "../utils/xssSanitizer.js";
import logger from "../utils/logger.js";

const fail = (status, message) => Object.assign(new Error(message), { statusCode: status });
const guard = (work) => async (req, res) => {
  try { return await work(req, res); }
  catch (error) {
    if (error.code === 11000) return res.status(409).json({ success: false, message: "Someone else just changed this. Reload the page." });
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    logger.error("Content request failed", error);
    return res.status(500).json({ success: false, message: "Unable to complete this request." });
  }
};
const keyOf = (req) => { if (!CONTENT_KEYS.includes(req.params.key)) throw fail(404, "Unknown content."); return req.params.key; };

// A short-lived pass that lets the storefront show drafts without ever seeing the editor's session.
const PREVIEW_MINUTES = 60;
const previewPass = () => { const until = Date.now() + PREVIEW_MINUTES * 60000; return `${until}.${hmac("content-preview", until)}`; };
export function validPreview(token) {
  const [until, signature] = String(token || "").split(".");
  return Number(until) > Date.now() && safeEqual(signature, hmac("content-preview", until));
}
export const checkPreview = (req, res) => (validPreview(req.get("x-preview-token")) ? res.json({ success: true }) : res.status(403).json({ success: false, message: "This preview has expired." }));
export const createPreview = (req, res) => res.json({ token: previewPass() });

export const publicContent = guard(async (req, res) => {
  const key = keyOf(req);
  const entry = await ContentEntry.findOne({ key }).lean();
  if (validPreview(req.get("x-preview-token"))) return res.set("Cache-Control", "no-store").json({ data: visibleContent(key, entry?.draft || entry?.published || null) });
  return res.json({ data: visibleContent(key, entry?.published || null) });
});

export const listContent = guard(async (req, res) => {
  const entries = new Map((await ContentEntry.find().select("-published -draft").lean()).map((entry) => [entry.key, entry]));
  const pending = new Set((await ContentEntry.find({ $expr: { $ne: ["$draft", "$published"] }, draft: { $ne: null } }).select("key").lean()).map((entry) => entry.key));
  return res.json(CONTENT_KEYS.map((key) => { const entry = entries.get(key); return { key, publishedAt: entry?.publishedAt || null, updatedAt: entry?.updatedAt || null, updatedBy: entry?.updatedBy || "", revision: entry?.revision || 0, hasDraft: pending.has(key) }; }));
});
export const readContent = guard(async (req, res) => {
  const key = keyOf(req);
  const [entry, revisions] = await Promise.all([ContentEntry.findOne({ key }).lean(), ContentRevision.find({ key }).sort({ number: -1 }).limit(50).select("-data").lean()]);
  return res.json({ key, draft: entry?.draft || entry?.published || null, published: entry?.published || null, draftVersion: entry?.draftVersion || 0, revision: entry?.revision || 0, publishedAt: entry?.publishedAt || null, revisions });
});

const expected = (body) => { if (!Number.isSafeInteger(body.draftVersion) || body.draftVersion < 0) throw fail(400, "Reload the page and try again."); return body.draftVersion; };
export const saveDraft = guard(async (req, res) => {
  const key = keyOf(req);
  const draftVersion = expected(req.body);
  const draft = cleanContent(key, req.body.data);
  // The unique key makes a first save race fail instead of overwriting.
  const entry = await ContentEntry.findOneAndUpdate({ key, draftVersion }, { $set: { draft, updatedBy: req.user.email }, $inc: { draftVersion: 1 } }, { upsert: draftVersion === 0, returnDocument: "after" });
  if (!entry) throw fail(409, "Someone else changed this draft. Reload the page to see their version.");
  return res.json({ draft: entry.draft, draftVersion: entry.draftVersion });
});
export const discardDraft = guard(async (req, res) => {
  const key = keyOf(req);
  const entry = await ContentEntry.findOneAndUpdate({ key, draftVersion: expected(req.body) }, [{ $set: { draft: "$published", updatedBy: { $literal: req.user.email }, draftVersion: { $add: ["$draftVersion", 1] } } }], { returnDocument: "after", updatePipeline: true });
  if (!entry) throw fail(409, "Someone else changed this draft. Reload the page.");
  return res.json({ draft: entry.draft, draftVersion: entry.draftVersion });
});

async function publish(req, key, filter, pick, note) {
  let entry;
  await mongoose.connection.transaction(async (session) => {
    entry = await ContentEntry.findOne(filter).session(session);
    if (!entry) throw fail(409, "Someone else changed this. Reload the page.");
    const data = cleanContent(key, await pick(entry, session));
    Object.assign(entry, { draft: data, published: data, publishedAt: new Date(), updatedBy: req.user.email });
    entry.draftVersion += 1; entry.revision += 1;
    entry.markModified("draft"); entry.markModified("published");
    await entry.save({ session });
    await ContentRevision.create([{ key, number: entry.revision, data, note, actorEmail: req.user.email }], { session });
  });
  return { draft: entry.draft, draftVersion: entry.draftVersion, revision: entry.revision, publishedAt: entry.publishedAt };
}
export const publishDraft = guard(async (req, res) => {
  const key = keyOf(req);
  const note = typeof req.body.note === "string" ? sanitizeText(req.body.note).slice(0, 200) : "";
  return res.json(await publish(req, key, { key, draftVersion: expected(req.body) }, (entry) => { if (!entry.draft) throw fail(400, "There is no draft to publish."); return entry.draft; }, note));
});
export const readRevision = guard(async (req, res) => {
  const revision = await ContentRevision.findOne({ key: keyOf(req), number: Number(req.params.number) || 0 }).lean();
  if (!revision) throw fail(404, "Version not found.");
  return res.json(revision);
});
// Rolling back publishes the old content as a new version, so nothing in the history is ever lost.
export const rollback = guard(async (req, res) => {
  const key = keyOf(req); const number = Number(req.params.number) || 0;
  return res.json(await publish(req, key, { key, draftVersion: expected(req.body) }, async (entry, session) => {
    const revision = await ContentRevision.findOne({ key, number }).session(session);
    if (!revision) throw fail(404, "Version not found.");
    return revision.data;
  }, `Went back to version ${number}`));
});

export const listMedia = guard(async (req, res) => {
  const { page, limit, skip } = parsePagination(req, 40, 100);
  const filter = req.query.kind === "video" ? { kind: "video" } : { kind: { $ne: "video" } };
  const [items, total] = await Promise.all([MediaAsset.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit), MediaAsset.countDocuments(filter)]);
  return res.json({ items, page, total, totalPages: Math.ceil(total / limit) });
});
export const addMedia = guard(async (req, res) => {
  const { url, alt = "", width, height, bytes } = req.body;
  if (typeof url !== "string" || url.length > 500 || !/^https:\/\/[^\s"'<>\\]+$/i.test(url)) throw fail(400, "Images need an https:// address.");
  const size = (value) => (Number.isSafeInteger(value) && value > 0 ? value : undefined);
  const kind = /^https:\/\/res\.cloudinary\.com\/[\w-]+\/video\//i.test(url) ? "video" : "image";
  const asset = await MediaAsset.findOneAndUpdate({ url }, { $set: { alt: sanitizeText(String(alt)).slice(0, 200) }, $setOnInsert: { url, kind, width: size(width), height: size(height), bytes: size(bytes), uploadedBy: req.user.email } }, { upsert: true, returnDocument: "after" });
  return res.status(201).json(asset);
});
export const removeMedia = guard(async (req, res) => {
  const asset = await MediaAsset.findById(req.params.id);
  if (!asset) throw fail(404, "Image not found.");
  const used = (await ContentEntry.find().lean()).filter((entry) => JSON.stringify([entry.draft, entry.published]).includes(JSON.stringify(asset.url))).map((entry) => entry.key);
  if (used.length) throw new ContentError("Still in use", used.join(", "));
  if (await Product.exists({ $or: [{ images: asset.url }, { videos: asset.url }, { "variants.image": asset.url }] })) throw new ContentError("Still in use", "a product");
  await asset.deleteOne();
  return res.json({ success: true });
});
