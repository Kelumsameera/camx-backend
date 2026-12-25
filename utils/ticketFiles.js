import { finished } from "node:stream/promises";
import mongoose from "mongoose";
import { fail } from "./http.js";

// Customers' photos and documents stay in the database, never on a public address. Only the ticket hands them out.
export const MAX_FILE = 5 * 1024 * 1024;
const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: "ticketFiles" });

// The type is decided by the content; what the browser claims is ignored.
export function typeOf(data) {
  if (data.length < 12) return null;
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (data.toString("latin1", 0, 5) === "%PDF-") return "application/pdf";
  return null;
}
export async function saveFile(data, name, ticket) {
  if (!Buffer.isBuffer(data) || !data.length) throw fail(400, "Choose a file.");
  if (data.length > MAX_FILE) throw fail(413, "Files can be up to 5 MB.");
  const type = typeOf(data);
  if (!type) throw fail(400, "Only JPG, PNG, WebP and PDF files can be attached.");
  const safe = String(name || "file").replace(/[^\p{L}\p{M}\p{N}\u200d._ -]/gu, "_").slice(-100);
  const stream = bucket().openUploadStream(safe, { metadata: { ticket, type } });
  stream.end(data);
  await finished(stream);
  return { id: stream.id, name: safe, type, size: data.length };
}
export function sendFile(res, file) {
  // Even a disguised file cannot run anything: no sniffing, no scripts, and documents are only downloaded.
  res.set({ "Content-Type": file.type, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, no-store", "Content-Disposition": `${file.type.startsWith("image/") ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}` });
  bucket().openDownloadStream(file.id).on("error", () => (res.headersSent ? res.destroy() : res.status(404).end())).pipe(res);
}
export const deleteFile = (id) => bucket().delete(id).catch(() => null);
