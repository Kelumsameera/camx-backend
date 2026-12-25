import { sanitizeRichText, sanitizeText } from "./xssSanitizer.js";

// Describes what each editable part of the site may hold. Anything not listed here is dropped, and
// a value that does not fit is refused with the place it was found.
export class ContentError extends Error { constructor(path, message) { super(`${path}: ${message}`); this.statusCode = 400; } }
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const text = (max, required = false) => (value, path) => {
  if (value !== undefined && value !== null && typeof value !== "string") throw new ContentError(path, "must be text");
  const clean = sanitizeText(value || "");
  if (required && !clean) throw new ContentError(path, "is required");
  if (clean.length > max) throw new ContentError(path, `can have ${max} characters at most`);
  return clean;
};
const html = (max) => (value, path) => {
  if (value !== undefined && value !== null && typeof value !== "string") throw new ContentError(path, "must be text");
  if ((value || "").length > max) throw new ContentError(path, "is too long");
  return sanitizeRichText(value || "");
};
const matching = (pattern, message, required) => (value, path) => {
  const clean = text(500, required)(value, path);
  if (clean && (!pattern.test(clean) || /[\\\s]/.test(clean))) throw new ContentError(path, message);
  return clean;
};
const link = (required) => matching(/^(\/(?!\/)|https:\/\/|tel:\+?\d|mailto:)/i, "must start with /, https://, tel: or mailto:", required);
const image = matching(/^(\/(?!\/)|https:\/\/)/i, "must be an https:// address or a file of this site");
const bool = (fallback) => (value) => (typeof value === "boolean" ? value : fallback);
const number = (min, max, fallback) => (value, path) => {
  if (value === undefined || value === null || value === "") return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new ContentError(path, `must be a whole number from ${min} to ${max}`);
  return value;
};
const oneOf = (...options) => (value, path) => { if (!options.includes(value)) throw new ContentError(path, `must be one of ${options.join(", ")}`); return value; };
const date = (value, path) => {
  if (value === undefined || value === null || value === "") return null;
  const parsed = new Date(value);
  if (typeof value !== "string" || Number.isNaN(parsed.getTime())) throw new ContentError(path, "is not a valid date");
  return parsed.toISOString();
};
const list = (item, max) => (value, path) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) throw new ContentError(path, `must be a list of at most ${max}`);
  return value.map((entry, index) => item(entry, `${path} ${index + 1}`));
};
const shape = (fields) => (value, path) => {
  if (!isObject(value)) throw new ContentError(path || "Content", "is missing");
  const result = Object.fromEntries(Object.entries(fields).map(([name, read]) => [name, read(value[name], path ? `${path}, ${name}` : name)]));
  if (result.startsAt && result.endsAt && result.endsAt <= result.startsAt) throw new ContentError(path || "Schedule", "the end must be after the start");
  return result;
};

const period = { startsAt: date, endsAt: date };
const button = shape({ label: text(40, true), href: link(true) });
const DATA = {
  hero: shape({ slides: list(shape({ heading: text(120, true), text: text(300), image, imageDark: image, mobileImage: image, alt: text(200), buttons: list(button, 3), visible: bool(true), ...period }), 8) }),
  categories: shape({ title: text(80), slugs: list(text(120, true), 12) }),
  products: shape({ title: text(80, true), source: oneOf("featured", "new", "bestsellers", "sale", "trending", "manual"), productIds: list(text(80, true), 12), limit: number(1, 12, 4), href: link() }),
  promo: shape({ title: text(100, true), text: text(240), image, mobileImage: image, alt: text(200), button: (value, path) => (isObject(value) && (value.label || value.href) ? button(value, path) : null) }),
  services: shape({ title: text(120, true), note: text(240), items: list(shape({ title: text(60, true), text: text(200), href: link(true), icon: oneOf("camera", "screen", "lock", "tools") }), 8) }),
  reviews: shape({ title: text(80, true) }),
  brands: shape({ title: text(80), logos: list(shape({ name: text(40, true), image }), 16) }),
  text: shape({ title: text(120), html: html(20000) }),
  recent: shape({}),
};
const section = (value, path) => {
  if (!isObject(value) || !Object.hasOwn(DATA, value.type)) throw new ContentError(path, "is not a known section type");
  return { ...shape({ id: text(40, true), type: text(20, true), visible: bool(true), ...period })(value, path), data: DATA[value.type](value.data, `${path} (${value.type})`) };
};
const links = list(shape({ label: text(40, true), href: link(true) }), 12);
const seo = { seoTitle: text(70), seoDescription: text(170) };
const infoPage = shape({ title: text(120, true), intro: text(600), updated: text(40), sections: list(shape({ title: text(160, true), html: html(20000) }), 40), ...seo });

const SCHEMAS = {
  home: shape({ sections: list(section, 30), ...seo }),
  site: shape({
    announcement: shape({ text: text(160), href: link(), ...period }),
    footer: shape({ tagline: text(240), newsletterTitle: text(100), newsletterText: text(200), groups: list(shape({ title: text(40, true), links }), 5), note: text(200) }),
    contact: shape({ title: text(120), intro: text(300), hours: text(120), whatsapp: matching(/^\+?\d{9,15}$/, "must be a phone number with country code, digits only"), whatsappMessage: text(200) }),
  }),
  about: infoPage, faq: infoPage, "shipping-policy": infoPage, "refund-policy": infoPage, "privacy-policy": infoPage, "terms-and-conditions": infoPage,
};
export const CONTENT_KEYS = Object.keys(SCHEMAS);
export const cleanContent = (key, value) => SCHEMAS[key](value, "");

// What visitors get: hidden and out-of-date parts are left out entirely, so plans are not disclosed early.
const live = (entry, now) => entry.visible !== false && (!entry.startsAt || new Date(entry.startsAt) <= now) && (!entry.endsAt || new Date(entry.endsAt) > now);
export function visibleContent(key, data, now = new Date()) {
  if (!data) return null;
  if (key === "home") return { ...data, sections: data.sections.filter((entry) => live(entry, now)).map((entry) => (entry.type === "hero" ? { ...entry, data: { slides: entry.data.slides.filter((slide) => live(slide, now)) } } : entry)) };
  if (key === "site" && !live(data.announcement, now)) return { ...data, announcement: { text: "", href: "", startsAt: null, endsAt: null } };
  return data;
}
