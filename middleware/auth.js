import mongoose from "mongoose";
import User from "../models/User.js";
import { isStaffRole, roleAllows } from "../config/permissions.js";
import { clearCookies, csrfToken, readSession } from "../utils/sessions.js";
import { safeEqual } from "../utils/secrets.js";
import logger from "../utils/logger.js";

const SAFE = ["GET", "HEAD", "OPTIONS"];
const REAUTH_MS = 15 * 60000;
const deny = (res, status, message, code) => res.status(status).json({ success: false, message, ...(code ? { code } : {}) });

export const mfaRequired = () => (process.env.ADMIN_MFA_REQUIRED ? process.env.ADMIN_MFA_REQUIRED === "true" : process.env.NODE_ENV === "production");

// Staff access also depends on two-step verification, so every check goes through here.
export function can(req, permission) {
  return Boolean(req.user) && !req.user.isBlocked && !req.user.mfaSetupRequired && roleAllows(req.user.role, permission);
}
export const isStaff = (req) => Boolean(req.user) && isStaffRole(req.user.role) && !req.user.mfaSetupRequired;

// Attaches the signed-in user. A missing or ended session is a guest; protected routes then answer 401.
export async function authenticate(req, res, next) {
  try {
    if (!req.headers.cookie) return next();
    if (mongoose.connection.readyState !== 1) return deny(res, 503, "Authentication temporarily unavailable");
    const session = await readSession(req, res);
    if (!session) return next();
    // Cookies travel by themselves, so a change must also carry the matching value only this site can read.
    if (!SAFE.includes(req.method) && !safeEqual(req.get("x-xsrf-token"), csrfToken(session))) {
      logger.security("Request without a valid CSRF token", { path: req.path });
      return deny(res, 403, "Your session could not be confirmed. Refresh the page and try again.", "CSRF");
    }
    const user = await User.findById(session.userId);
    if (!user || user.isBlocked || (user.tokenVersion ?? 0) !== session.userVersion) {
      await session.deleteOne();
      clearCookies(res);
      return next();
    }
    req.session = session;
    res.set("Cache-Control", "no-store"); // Answers for one person must never be kept by a shared cache.
    if (session.mfaPending) { req.pendingUser = user; return next(); }
    const { _id, email, firstName, lastName, role, isEmailVerified, isBlocked, image } = user;
    req.user = { _id, id: _id, email, firstName, lastName, role, isEmailVerified, isBlocked, image, location: user.location || "", mfaEnabled: Boolean(user.mfa?.enabled), mfaSetupRequired: isStaffRole(role) && !user.mfa?.enabled && mfaRequired() };
    return next();
  } catch (error) {
    logger.error("Authentication middleware error", error);
    return deny(res, 503, "Authentication temporarily unavailable");
  }
}

export function requireAuth(req, res, next) {
  return req.user ? next() : deny(res, 401, "Please sign in to continue.");
}

export const allow = (permission) => (req, res, next) => {
  if (!req.user) return deny(res, 401, "Please sign in to continue.");
  if (can(req, permission)) return next();
  if (req.user.mfaSetupRequired) return deny(res, 403, "Set up two-step verification to open the admin area.", "MFA_SETUP_REQUIRED");
  return deny(res, 403, "Your account does not have access to this.");
};

// Sensitive changes need the password (or authenticator code) again unless it was given a moment ago.
export function requireRecentAuth(req, res, next) {
  if (Date.now() - new Date(req.session?.verifiedAt || 0).getTime() < REAUTH_MS) return next();
  return deny(res, 403, "Confirm it is you to continue.", "REAUTH_REQUIRED");
}
