import Setting from "../models/Setting.js";
import logger from "./logger.js";

// Settings the server itself needs often, kept in memory. Another server picks a change up within a minute.
// A value saved by an administrator wins over the environment variable.
let saved = {};
export async function loadOperations() {
  try { saved = (await Setting.findOne({ key: "store" }).select("operations").lean())?.operations || {}; }
  catch (error) { logger.error("Store settings could not be read", error); }
}
let timer;
export async function watchOperations(everyMs = 60000) { await loadOperations(); timer ||= setInterval(loadOperations, everyMs).unref(); }

export const alertAddress = () => (saved.alertEmail || process.env.ADMIN_ALERT_EMAIL || process.env.EMAIL || "").trim();
export const returnWindowDays = () => saved.returnDays ?? (Number(process.env.RETURN_WINDOW_DAYS) || 7);
