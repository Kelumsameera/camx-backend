import Setting from "../models/Setting.js";
import Subscriber from "../models/Subscriber.js";
import { can } from "../middleware/auth.js";
import { isValidEmail, parsePagination } from "../middleware/validate.js";
import { sanitizeText } from "../utils/xssSanitizer.js";
import { alertAddress, loadOperations, returnWindowDays } from "../utils/storeSettings.js";
import logger from "../utils/logger.js";

const TEXT_FIELDS = ["announcement", "promoTitle", "promoText", "contactPhone", "contactEmail", "contactAddress"];
// Public identifiers only. The strict formats matter: these values end up in script addresses and page headers.
const MARKETING = { ga4: /^G-[A-Z0-9]{4,15}$/, googleAds: /^AW-\d{6,15}$/, googleAdsPurchase: /^[\w-]{6,60}$/, metaPixel: /^\d{10,20}$/, googleVerification: /^[\w=-]{20,100}$/, metaVerification: /^[a-z0-9]{20,100}$/ };
const URL_FIELDS = ["facebook", "instagram", "youtube", "linkedin"];

function publicSettings(setting) {
  const shipping = setting?.shipping?.flatRate === undefined ? null : { flatRate: setting.shipping.flatRate, freeThreshold: setting.shipping.freeThreshold ?? null, districtRates: Object.fromEntries(setting.shipping.districtRates || []) };
  return { ...Object.fromEntries([...TEXT_FIELDS, "promoLink", ...URL_FIELDS].map((field) => [field, setting?.[field] || ""])), shipping, pcBuilder: Boolean(setting?.pcBuilder?.enabled), marketing: Object.fromEntries(Object.keys(MARKETING).map((name) => [name, setting?.marketing?.[name] || ""])) };
}

export async function getSettings(req, res) {
  try { return res.json(publicSettings(await Setting.findOne({ key: "store" }))); }
  catch (error) { logger.error("Settings read failed", error); return res.status(500).json({ message: "Unable to load settings." }); }
}

export async function updateSettings(req, res) {
  const update = {};
  for (const field of [...TEXT_FIELDS, "promoLink", ...URL_FIELDS]) {
    const value = req.body[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return res.status(400).json({ message: `Invalid value for ${field}.` });
    update[field] = sanitizeText(value);
  }
  if (URL_FIELDS.some((field) => update[field] && !/^https:\/\//i.test(update[field]))) return res.status(400).json({ message: "Social links must start with https://" });
  if (update.promoLink && !/^(\/(?!\/)|https:\/\/)/i.test(update.promoLink)) return res.status(400).json({ message: "The promotion link must start with / or https://" });
  if (update.contactEmail && !isValidEmail(update.contactEmail)) return res.status(400).json({ message: "Enter a valid contact email." });
  if (req.body.marketing) {
    if (!can(req, "settings")) return res.status(403).json({ message: "Only an administrator can change tracking tags." });
    for (const [name, format] of Object.entries(MARKETING)) {
      const value = req.body.marketing[name];
      if (value === undefined) continue;
      if (typeof value !== "string" || (value.trim() && !format.test(value.trim()))) return res.status(400).json({ message: `That is not a valid value for ${name}.` });
      update[`marketing.${name}`] = value.trim();
    }
  }
  if (req.body.shipping) {
    const { flatRate, freeThreshold = null, districtRates = {} } = req.body.shipping;
    const amount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1000000;
    if (!amount(flatRate) || (freeThreshold !== null && !amount(freeThreshold)) || typeof districtRates !== "object" || Object.entries(districtRates).some(([name, rate]) => !/^[A-Za-z ]{2,40}$/.test(name) || !amount(rate))) return res.status(400).json({ message: "Delivery rates must be positive amounts." });
    update.shipping = { flatRate, freeThreshold, districtRates };
  }
  try {
    const setting = await Setting.findOneAndUpdate({ key: "store" }, { $set: update }, { upsert: true, returnDocument: "after", runValidators: true });
    return res.json(publicSettings(setting));
  } catch (error) {
    if (error.name === "ValidationError") return res.status(400).json({ message: "One of the values is too long." });
    logger.error("Settings update failed", error);
    return res.status(500).json({ message: "Unable to save settings." });
  }
}

const businessOf = (setting) => ({ legalName: "", registrationNumber: "", taxNumber: "", invoiceNote: "", ...setting?.business });
export async function getBusiness(req, res) {
  try {
    const setting = await Setting.findOne({ key: "store" }).select("business").lean();
    return res.json({ ...businessOf(setting), ...(can(req, "settings") ? { alertEmail: alertAddress(), returnDays: returnWindowDays() } : {}) });
  } catch (error) { logger.error("Business settings read failed", error); return res.status(500).json({ message: "Unable to load settings." }); }
}
export async function updateBusiness(req, res) {
  const { alertEmail = "", returnDays } = req.body;
  const business = {};
  for (const [field, max] of [["legalName", 150], ["registrationNumber", 60], ["taxNumber", 60], ["invoiceNote", 1000]]) {
    const value = req.body[field] ?? "";
    if (typeof value !== "string" || value.length > max) return res.status(400).json({ message: "One of the values is too long." });
    business[field] = field === "invoiceNote" ? value.split("\n").map(sanitizeText).join("\n") : sanitizeText(value);
  }
  if (typeof alertEmail !== "string" || (alertEmail.trim() && !isValidEmail(alertEmail.trim()))) return res.status(400).json({ message: "Enter a valid address for alerts." });
  if (!Number.isInteger(returnDays) || returnDays < 0 || returnDays > 365) return res.status(400).json({ message: "Returns can be open for 0 to 365 days." });
  try {
    await Setting.updateOne({ key: "store" }, { $set: { business, operations: { alertEmail: alertEmail.trim().toLowerCase(), returnDays } } }, { upsert: true, runValidators: true });
    await loadOperations();
    return res.json({ ...business, alertEmail: alertAddress(), returnDays: returnWindowDays() });
  } catch (error) { logger.error("Business settings update failed", error); return res.status(500).json({ message: "Unable to save settings." }); }
}

export async function subscribe(req, res) {
  if (!isValidEmail(req.body.email) || req.body.email.length > 254) return res.status(400).json({ message: "Enter a valid email address." });
  const email = req.body.email.trim().toLowerCase();
  try {
    await Subscriber.updateOne({ email }, { $setOnInsert: { email } }, { upsert: true });
    return res.json({ success: true, message: "Thanks for subscribing!" });
  } catch (error) {
    if (error.code === 11000) return res.json({ success: true, message: "Thanks for subscribing!" });
    logger.error("Subscribe failed", error);
    return res.status(500).json({ message: "Unable to subscribe right now." });
  }
}

export async function listSubscribers(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req, 50, 100);
    const [subscribers, total] = await Promise.all([Subscriber.find().sort({ createdAt: -1 }).skip(skip).limit(limit).select("email createdAt"), Subscriber.countDocuments()]);
    return res.json({ subscribers, page, total, totalPages: Math.ceil(total / limit) });
  } catch (error) { logger.error("Subscriber list failed", error); return res.status(500).json({ message: "Unable to load subscribers." }); }
}
