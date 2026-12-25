import Session from "../models/Session.js";
import LoginEvent from "../models/LoginEvent.js";
import { isStaffRole } from "../config/permissions.js";
import { hmac, randomToken, sha256 } from "./secrets.js";
import logger from "./logger.js";

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const number = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
const limits = (role) => (isStaffRole(role)
  ? { idle: number(process.env.STAFF_SESSION_IDLE_MINUTES, 60) * MINUTE, total: number(process.env.STAFF_SESSION_HOURS, 12) * HOUR }
  : { idle: number(process.env.CUSTOMER_SESSION_IDLE_DAYS, 14) * DAY, total: number(process.env.CUSTOMER_SESSION_DAYS, 60) * DAY });
const ROTATE_AFTER = 6 * HOUR;
const GRACE = MINUTE; // Requests already on their way with the old value still work.

const secure = () => process.env.NODE_ENV === "production";
// __Host- cookies are refused by browsers unless they are Secure, host-only and valid for the whole site.
export const sessionCookie = () => (secure() ? "__Host-camx_session" : "camx_session");
const CSRF_COOKIE = "XSRF-TOKEN"; // axios copies this into the X-XSRF-TOKEN header by itself.
const options = (extra) => ({ secure: secure(), sameSite: "lax", path: "/", ...extra });

export function readCookie(req, name) {
  for (const part of (req.headers.cookie || "").split(";")) {
    const at = part.indexOf("=");
    if (part.slice(0, at).trim() === name) { try { return decodeURIComponent(part.slice(at + 1).trim()); } catch { return ""; } }
  }
  return "";
}

export const csrfToken = (session) => hmac("csrf", String(session._id));

function writeCookies(res, session, token) {
  const maxAge = Math.max(0, session.expiresAt.getTime() - Date.now());
  res.cookie(sessionCookie(), token, options({ httpOnly: true, maxAge }));
  res.cookie(CSRF_COOKIE, csrfToken(session), options({ httpOnly: false, maxAge }));
}
export function clearCookies(res) {
  res.clearCookie(sessionCookie(), options({ httpOnly: true }));
  res.clearCookie(CSRF_COOKIE, options({ httpOnly: false }));
}

const AGENTS = [["Edg/", "Edge"], ["OPR/", "Opera"], ["SamsungBrowser", "Samsung Internet"], ["Firefox/", "Firefox"], ["Chrome/", "Chrome"], ["Safari/", "Safari"]];
const SYSTEMS = [["Windows", "Windows"], ["Android", "Android"], ["iPhone", "iPhone"], ["iPad", "iPad"], ["Mac OS", "macOS"], ["Linux", "Linux"]];
export function describeDevice(agent = "") {
  const find = (list) => list.find(([mark]) => agent.includes(mark))?.[1];
  return [find(AGENTS) || "Unknown browser", find(SYSTEMS)].filter(Boolean).join(" on ");
}
export const clientOf = (req) => ({ ip: req.clientIp || req.ip, device: describeDevice(req.get("user-agent")) });

// Signing in always creates a new session, so a value planted before sign-in is worthless afterwards.
export async function openSession(req, res, user, { method = "password", mfaPending = false } = {}) {
  if (req.session) await Session.deleteOne({ _id: req.session._id });
  const token = randomToken();
  const { idle, total } = limits(user.role);
  const now = Date.now();
  const session = await Session.create({
    userId: user._id, tokenHash: sha256(token), userVersion: user.tokenVersion ?? 0, method, mfaPending, ...clientOf(req),
    idleMs: mfaPending ? 10 * MINUTE : idle, expiresAt: new Date(now + (mfaPending ? 10 * MINUTE : total)), lastSeenAt: new Date(now), verifiedAt: new Date(now),
  });
  writeCookies(res, session, token);
  req.session = session;
  return session;
}

export async function completeMfa(req, res, user) { return openSession(req, res, user, { method: `${req.session.method}+mfa` }); }

// Finds the live session behind the request, extends it, and now and then replaces its secret.
export async function readSession(req, res) {
  const token = readCookie(req, sessionCookie());
  if (!token) return null;
  const tokenHash = sha256(token);
  const now = new Date();
  let session = await Session.findOne({ tokenHash });
  if (!session) {
    session = await Session.findOne({ previousTokenHash: tokenHash });
    if (session && session.previousValidUntil <= now) {
      // A replaced secret came back: either the browser or a thief holds an old copy, so nobody keeps this session.
      logger.security("Replaced session token reused", { userId: String(session.userId) });
      await Session.deleteOne({ _id: session._id });
      session = null;
    }
  }
  if (!session || session.expiresAt <= now || now - session.lastSeenAt > session.idleMs) {
    if (session) await Session.deleteOne({ _id: session._id });
    clearCookies(res);
    return null;
  }
  if (now - session.rotatedAt > ROTATE_AFTER && session.tokenHash === tokenHash && !session.mfaPending) {
    const next = randomToken();
    // Only one of several parallel requests wins; the others stay valid through the grace period.
    const rotated = await Session.findOneAndUpdate({ _id: session._id, tokenHash }, { $set: { tokenHash: sha256(next), previousTokenHash: tokenHash, previousValidUntil: new Date(now.getTime() + GRACE), rotatedAt: now, lastSeenAt: now } }, { returnDocument: "after" });
    if (rotated) { session = rotated; writeCookies(res, session, next); }
  } else if (now - session.lastSeenAt > MINUTE) await Session.updateOne({ _id: session._id }, { $set: { lastSeenAt: now } });
  return session;
}

export const endSessions = (userId, { except, session } = {}) => Session.deleteMany({ userId, ...(except ? { _id: { $ne: except } } : {}) }, { session });

export const recordLogin = (req, { user, email, outcome, method }) => LoginEvent.create({ userId: user?._id || null, email: email || user.email, outcome, method, ...clientOf(req) }).catch((error) => logger.error("Login history failed", error));

// Slows guessing against one account even when it comes from many addresses. Unknown emails behave the same.
export async function tooManyFailures(email) {
  return (await LoginEvent.countDocuments({ email, outcome: { $in: ["failed", "mfa_failed"] }, at: { $gt: new Date(Date.now() - 15 * MINUTE) } })) >= 20;
}
