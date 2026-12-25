import { fail } from "./http.js";
import { sanitizeText } from "./xssSanitizer.js";

const clean = (value, max) => sanitizeText(typeof value === "string" ? value : "").slice(0, max);
const rows = (value, max, read) => (Array.isArray(value) ? value.slice(0, max).map(read).filter(Boolean) : undefined);
const ids = (value) => (Array.isArray(value) ? [...new Set(value.filter((id) => typeof id === "string" && id && id.length <= 150))].slice(0, 12) : undefined);
export const CONDITIONS = ["new", "open_box", "refurbished", "used"];

// Electronics details. Only what staff entered is stored; nothing is guessed, and an unknown stays an unknown.
export function readExtras(body) {
  const result = {
    attributes: rows(body.attributes, 80, (row) => { const [name, value] = [clean(row?.name, 60), clean(row?.value, 300)]; return name && value ? { name, value } : null; }),
    compatibility: rows(body.compatibility, 60, (row) => { const item = clean(row?.item, 120); return item ? { item, status: ["yes", "no"].includes(row.status) ? row.status : "unknown", note: clean(row.note, 200) } : null; }),
    documents: rows(body.documents, 12, (row) => {
      const title = clean(row?.title, 100);
      if (!title && !row?.url) return null;
      if (!title || typeof row.url !== "string" || !/^https:\/\/[^\s"'<>\\]{4,500}$/i.test(row.url)) throw fail(400, "Every document needs a title and an https:// address.");
      return { title, url: row.url };
    }),
    videos: rows(body.videos, 6, (url) => {
      if (!url) return null;
      // Uploaded to the shop's own Cloudinary library, or a YouTube video.
      if (typeof url === "string" && url.length <= 500 && /^https:\/\/res\.cloudinary\.com\/[\w-]+\/video\/upload\/[\w\-./%]+\.(mp4|webm|mov)$/i.test(url)) return url;
      const id = /^https:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{11})(?:[?&#].*)?$/.exec(url)?.[1];
      if (!id) throw fail(400, "Videos must be uploaded here or be YouTube addresses.");
      return id;
    }),
    accessories: ids(body.accessories), boughtTogether: ids(body.boughtTogether),
    bundleItems: rows(body.bundleItems, 20, (row) => (row && typeof row.productId === "string" && Number.isSafeInteger(row.quantity) && row.quantity > 0 ? { productId: row.productId, variantSku: clean(row.variantSku, 60), quantity: row.quantity } : null)),
  };
  if (body.condition !== undefined) result.condition = CONDITIONS.includes(body.condition) ? body.condition : "";
  if (body.trackSerials !== undefined) result.trackSerials = body.trackSerials === true;
  if (body.reorderLevel !== undefined) result.reorderLevel = Math.max(0, Math.trunc(Number(body.reorderLevel) || 0));
  if (body.warranty !== undefined) {
    const months = Number(body.warranty?.months);
    result.warranty = { months: Number.isSafeInteger(months) && months > 0 && months <= 240 ? months : null, type: ["manufacturer", "store"].includes(body.warranty?.type) ? body.warranty.type : "", note: clean(body.warranty?.note, 500) };
  }
  if (body.preorder !== undefined) {
    const { enabled, remaining, availableFrom, note } = body.preorder || {};
    const date = availableFrom ? new Date(availableFrom) : null;
    if (date && Number.isNaN(date.getTime())) throw fail(400, "The pre-order date is not valid.");
    result.preorder = { enabled: enabled === true, ...(remaining === undefined ? {} : { remaining: Math.max(0, Math.trunc(Number(remaining) || 0)) }), availableFrom: date, note: clean(note, 200) };
  }
  return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== undefined));
}
export const takesPreorder = (product, quantity) => Boolean(product.preorder?.enabled && !product.variants?.length && product.preorder.remaining >= quantity);
