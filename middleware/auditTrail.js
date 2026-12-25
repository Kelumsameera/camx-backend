import AuditLog from "../models/AuditLog.js";
import logger from "../utils/logger.js";
import { isStaff } from "./auth.js";

// Records every successful change made by an admin: who, what and which fields, never the values.
export function auditTrail(req, res, next) {
  if (!isStaff(req) || ["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const entry = { actorEmail: req.user.email, method: req.method, path: req.originalUrl.split("?")[0].slice(0, 300) };
  if (/\/(bag|quote|login|google-login|logout|reauth)$/.test(entry.path)) return next();
  res.on("finish", () => {
    if (res.statusCode >= 400) return;
    AuditLog.create({ ...entry, fields: Object.keys(req.body || {}).slice(0, 40), status: res.statusCode }).catch((error) => logger.error("Audit log failed", error));
  });
  return next();
}
