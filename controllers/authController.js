import crypto from "node:crypto";
import bcrypt from "bcrypt";
import mongoose from "mongoose";
import { OAuth2Client } from "google-auth-library";
import User from "../models/User.js";
import Session from "../models/Session.js";
import LoginEvent from "../models/LoginEvent.js";
import Otp from "../models/otp.js";
import { isStaffRole, permissionsOf } from "../config/permissions.js";
import { mfaRequired } from "../middleware/auth.js";
import { isValidEmail } from "../middleware/validate.js";
import { mailEnabled, queueEmailSafely } from "../utils/emailQueue.js";
import { storeUrl } from "../utils/mailer.js";
import { hmac, randomToken, safeEqual, seal, unseal } from "../utils/secrets.js";
import { clearCookies, clientOf, completeMfa, describeDevice, endSessions, openSession, readCookie, recordLogin, tooManyFailures } from "../utils/sessions.js";
import { matchTotp, newTotpSecret, totpUri } from "../utils/totp.js";
import { sanitizeText } from "../utils/xssSanitizer.js";
import logger from "../utils/logger.js";

const CODE_MINUTES = 10;
const CODE_MS = CODE_MINUTES * 60000;
const fail = (res, status, message, code) => res.status(status).json({ success: false, message, ...(code ? { code } : {}) });
const run = (label, message, work) => async (req, res) => {
  try { return await work(req, res); }
  catch (error) { logger.error(`${label} failed`, new Error(error.message)); return fail(res, 500, message); }
};
const whenText = () => `${new Date().toLocaleString("en-GB", { timeZone: "Asia/Colombo", dateStyle: "medium", timeStyle: "short" })} (Sri Lanka time)`;
const validPassword = (value) => typeof value === "string" && value.length >= 8 && Buffer.byteLength(value) <= 72; // bcrypt ignores anything past 72 bytes.
const hashPassword = (value) => bcrypt.hash(value, 10);
// Compared when no account exists so response time does not reveal registered emails.
const DUMMY_HASH = bcrypt.hashSync(randomToken(16), 10);
const emailOf = (value) => (isValidEmail(value) && value.length <= 254 ? value.trim().toLowerCase() : null);

export function profileOf(user) {
  const { _id, email, firstName, lastName, role, isEmailVerified, isBlocked, image, phone, addresses } = user;
  const staff = isStaffRole(role);
  return { _id, id: _id, email, firstName, lastName, role, isEmailVerified, isBlocked, image, phone: phone || "", addresses: addresses || [], hasPassword: user.passwordSet !== false, googleLinked: Boolean(user.googleId), mfaEnabled: Boolean(user.mfa?.enabled), ...(staff ? { permissions: permissionsOf(role), location: user.location || "", mfaSetupRequired: !user.mfa?.enabled && mfaRequired() } : {}) };
}

export const notifySecurity = (user, change) => queueEmailSafely({ to: user.email, template: "security_change", data: { change, time: whenText(), url: storeUrl("/account/security") } });

// ---------- One-time codes ----------
const codeHash = (key, code) => hmac("otp", `${key}:${code}`);
// Verification codes use their own key so they can never be used to reset a password.
const verifyKey = (email) => `verify:${email}`;

async function issueCode(key, email, template) {
  if (await Otp.exists({ email: key, createdAt: { $gt: new Date(Date.now() - 60000) } })) return false;
  const code = crypto.randomInt(100000, 1000000).toString();
  await Otp.findOneAndUpdate({ email: key }, { $set: { otp: codeHash(key, code), attempts: 0, createdAt: new Date() } }, { upsert: true, timestamps: false, overwriteImmutable: true });
  await queueEmailSafely({ to: email, template, data: { code, minutes: CODE_MINUTES }, validHours: CODE_MINUTES / 60 });
  return true;
}
// Every valid-shaped attempt uses up one of five tries.
async function checkCode(key, code) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) return null;
  const attempt = await Otp.findOneAndUpdate({ email: key, createdAt: { $gt: new Date(Date.now() - CODE_MS) }, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } }, { returnDocument: "after" }).select("+otp");
  return attempt && safeEqual(attempt.otp, codeHash(key, code.trim())) ? attempt : null;
}

// ---------- Signing in ----------
async function finishSignIn(req, res, user, method, status = 200) {
  const { device } = clientOf(req);
  const [before, sameDevice] = await Promise.all([LoginEvent.exists({ userId: user._id, outcome: "success" }), LoginEvent.exists({ userId: user._id, outcome: "success", device })]);
  if (method.endsWith("+mfa")) await completeMfa(req, res, user); else await openSession(req, res, user, { method });
  await recordLogin(req, { user, outcome: "success", method });
  if (before && !sameDevice) queueEmailSafely({ to: user.email, template: "new_sign_in", data: { device, time: whenText(), url: storeUrl("/account/security") } });
  return res.status(status).json({ success: true, message: "Signed in.", user: profileOf(user) });
}
async function secondStep(req, res, user, method) {
  if (!user.mfa?.enabled) return finishSignIn(req, res, user, method);
  await openSession(req, res, user, { method, mfaPending: true });
  return res.json({ success: true, mfaRequired: true, message: "Enter the code from your authenticator app." });
}

export const registrationNeedsCode = () => mailEnabled() && process.env.REQUIRE_EMAIL_VERIFICATION !== "false";

export const register = run("Registration", "Error creating user", async (req, res) => {
  const { firstName, lastName, password } = req.body;
  const email = emailOf(req.body.email);
  if (!email) return fail(res, 400, "Please provide a valid email address.");
  if (![firstName, lastName].every((name) => typeof name === "string" && sanitizeText(name) && name.length <= 80)) return fail(res, 400, "Please provide your first and last name.");
  if (!validPassword(password)) return fail(res, 400, "Password must be 8 to 72 characters long.");
  const needsCode = registrationNeedsCode();
  const [existing, hash] = await Promise.all([User.findOne({ email }), hashPassword(password)]);
  // Client-supplied roles are ignored: every registration is a customer.
  const details = { firstName: sanitizeText(firstName), lastName: sanitizeText(lastName), password: hash, passwordSet: true, role: "customer" };

  if (!needsCode) {
    if (existing && !existing.registrationPending) return fail(res, 400, "A user with this email already exists.");
    if (existing) return fail(res, 503, "Registration is unavailable right now. Please contact us.");
    const user = await User.create({ email, ...details });
    return finishSignIn(req, res, user, "password", 201);
  }
  // The answer is the same whether or not the address is known; only its owner learns more, by email.
  if (existing && !existing.registrationPending) queueEmailSafely({ to: email, template: "already_registered", dedupeKey: `already:${email}:${Math.floor(Date.now() / 3600000)}`, data: { url: storeUrl("/login") } });
  else {
    if (existing) await User.updateOne({ _id: existing._id, registrationPending: true }, { $set: details });
    else await User.updateOne({ email }, { $setOnInsert: { ...details, isEmailVerified: false, registrationPending: true } }, { upsert: true, runValidators: true, setDefaultsOnInsert: true });
    await issueCode(verifyKey(email), email, "verify_email");
  }
  return res.status(202).json({ success: true, verificationRequired: true, message: "We emailed you a 6-digit code." });
});

// The password is needed again: without it, someone who registered another person's address first
// would have their own password confirmed by the real owner's code.
export const confirmRegistration = run("Registration confirmation", "Unable to confirm your email.", async (req, res) => {
  const email = emailOf(req.body.email);
  const wrong = () => fail(res, 400, "That code is wrong or has expired.");
  if (!email || typeof req.body.password !== "string") return wrong();
  const attempt = await checkCode(verifyKey(email), req.body.code);
  const user = await User.findOne({ email, registrationPending: true, isBlocked: false }).select("+password");
  if (!attempt || !(await bcrypt.compare(req.body.password, user?.password || DUMMY_HASH))) return wrong();
  user.set({ isEmailVerified: true, registrationPending: false });
  await Promise.all([user.save(), Otp.deleteOne({ _id: attempt._id })]);
  queueEmailSafely({ to: email, template: "welcome", dedupeKey: `welcome:${user._id}`, data: { name: user.firstName, url: storeUrl("/account") } });
  return finishSignIn(req, res, user, "password", 201);
});

export const login = run("Login", "Login failed", async (req, res) => {
  const email = emailOf(req.body.email);
  const { password } = req.body;
  if (!email || typeof password !== "string" || !password) return fail(res, 400, "Email and password are required.");
  if (await tooManyFailures(email)) return fail(res, 429, "Too many failed sign-ins for this account. Try again in 15 minutes or reset your password.");
  const user = await User.findOne({ email }).select("+password");
  // Same answer for an unknown email and a wrong password.
  if (!(await bcrypt.compare(password, user?.password || DUMMY_HASH)) || !user) {
    logger.security("Failed login attempt", {});
    await recordLogin(req, { user, email, outcome: "failed" });
    return fail(res, 401, "Incorrect email or password.");
  }
  if (user.isBlocked) { await recordLogin(req, { user, outcome: "blocked" }); return fail(res, 403, "User is blocked. Contact admin."); }
  if (user.registrationPending) { await issueCode(verifyKey(email), email, "verify_email"); return fail(res, 403, "Confirm your email first. We sent you a 6-digit code.", "EMAIL_NOT_VERIFIED"); }
  return secondStep(req, res, user, "password");
});

const normalizeRecovery = (code) => String(code).toUpperCase().replace(/[^A-Z0-9]/g, "");
const recoveryHash = (user, code) => hmac("recovery", `${user._id}:${normalizeRecovery(code)}`);

// Accepts an authenticator code once, or a recovery code once. The conditional updates make reuse impossible.
async function useSecondFactor(user, code) {
  if (typeof code !== "string") return false;
  if (/^\d{6}$/.test(code.trim())) {
    const { mfa } = await User.findById(user._id).select("+mfa.secret +mfa.lastStep");
    const step = mfa?.secret ? matchTotp(unseal("mfa", mfa.secret), code.trim(), mfa.lastStep) : null;
    return step !== null && (await User.updateOne({ _id: user._id, "mfa.lastStep": { $lt: step } }, { $set: { "mfa.lastStep": step } })).modifiedCount === 1;
  }
  const hash = recoveryHash(user, code);
  const used = (await User.updateOne({ _id: user._id, "mfa.recoveryCodes": hash }, { $pull: { "mfa.recoveryCodes": hash } })).modifiedCount === 1;
  if (used) notifySecurity(user, "A recovery code was used to sign in");
  return used;
}

export const verifyMfa = run("Second step", "Unable to check the code.", async (req, res) => {
  const user = req.pendingUser;
  if (!user) return fail(res, 401, "Sign in again to continue.");
  const attempt = await Session.findOneAndUpdate({ _id: req.session._id, mfaAttempts: { $lt: 5 } }, { $inc: { mfaAttempts: 1 } });
  if (!attempt || (await tooManyFailures(user.email))) { await Session.deleteOne({ _id: req.session._id }); clearCookies(res); return fail(res, 401, "Too many wrong codes. Sign in again."); }
  if (!(await useSecondFactor(user, req.body.code))) { await recordLogin(req, { user, outcome: "mfa_failed" }); return fail(res, 400, "That code is wrong or was already used."); }
  return finishSignIn(req, res, user, `${req.session.method}+mfa`);
});

// ---------- Google ----------
export const googleClient = new OAuth2Client();
const nonceCookie = () => (process.env.NODE_ENV === "production" ? "__Host-camx_google" : "camx_google");
const nonceOptions = () => ({ httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/" });

// The nonce ties Google's token to this browser, so a token taken from elsewhere cannot be replayed here.
export function googleNonce(req, res) {
  if (!process.env.GOOGLE_CLIENT_ID) return res.json({ enabled: false });
  const nonce = randomToken(24);
  res.cookie(nonceCookie(), nonce, { ...nonceOptions(), maxAge: 3600000 });
  return res.json({ enabled: true, clientId: process.env.GOOGLE_CLIENT_ID, nonce });
}

async function googleIdentity(req, res) {
  if (!process.env.GOOGLE_CLIENT_ID) { fail(res, 503, "Google sign-in is not available."); return null; }
  const nonce = readCookie(req, nonceCookie());
  res.clearCookie(nonceCookie(), nonceOptions());
  try {
    if (typeof req.body.credential !== "string" || req.body.credential.length > 5000) throw new Error("No credential");
    // Checks the signature, issuer, audience and expiry against Google's published keys.
    const ticket = await googleClient.verifyIdToken({ idToken: req.body.credential, audience: process.env.GOOGLE_CLIENT_ID });
    const claims = ticket.getPayload();
    if (!nonce || !safeEqual(claims.nonce, nonce)) throw new Error("Nonce mismatch");
    if (!claims.sub || claims.email_verified !== true || !emailOf(claims.email)) throw new Error("Email not verified");
    const email = emailOf(claims.email);
    // Google vouches for who controls the mailbox only for its own addresses and Workspace domains.
    return { sub: claims.sub, email, authoritative: email.endsWith("@gmail.com") || Boolean(claims.hd), firstName: sanitizeText(claims.given_name || "").slice(0, 80), lastName: sanitizeText(claims.family_name || "").slice(0, 80), picture: claims.picture };
  } catch (error) {
    logger.security("Google sign-in rejected", { reason: String(error.message).split(":")[0].slice(0, 80) });
    fail(res, 401, "Google sign-in failed. Please try again.");
    return null;
  }
}

export const googleLogin = run("Google sign-in", "Google sign-in failed", async (req, res) => {
  const google = await googleIdentity(req, res);
  if (!google) return undefined;
  let user = await User.findOne({ googleId: google.sub });
  if (!user) {
    user = await User.findOne({ email: google.email });
    if (user?.googleId) return fail(res, 409, "This email is linked to a different Google account.");
    if (user && !user.isBlocked) {
      if (isStaffRole(user.role) || !google.authoritative) return fail(res, 409, "Sign in with your password first, then link Google from your account page.", "LINK_REQUIRED");
      // Whoever registered this address with a password never proved they own it. Google just did,
      // so that password and every session it opened stop working.
      const unproven = !user.isEmailVerified;
      user = await User.findOneAndUpdate({ _id: user._id, googleId: { $exists: false } }, { $set: { googleId: google.sub, isEmailVerified: true, registrationPending: false, ...(unproven ? { password: await hashPassword(randomToken()), passwordSet: false } : {}) }, ...(unproven ? { $inc: { tokenVersion: 1 } } : {}) }, { returnDocument: "after" });
      if (!user) return fail(res, 409, "Please try again.");
      if (unproven) await endSessions(user._id);
      notifySecurity(user, "Google sign-in was linked");
    } else if (!user) {
      try { user = await User.create({ email: google.email, googleId: google.sub, firstName: google.firstName || "Google", lastName: google.lastName || "User", password: await hashPassword(randomToken()), passwordSet: false, role: "customer", isEmailVerified: true, ...(/^https:\/\//.test(google.picture || "") ? { image: google.picture } : {}) }); }
      catch (error) { if (error.code !== 11000) throw error; return fail(res, 409, "Please try again."); }
      queueEmailSafely({ to: user.email, template: "welcome", dedupeKey: `welcome:${user._id}`, data: { name: user.firstName, url: storeUrl("/account") } });
    }
  }
  if (user.isBlocked) { await recordLogin(req, { user, outcome: "blocked", method: "google" }); return fail(res, 403, "User is blocked. Contact admin."); }
  return secondStep(req, res, user, "google");
});

export const linkGoogle = run("Google link", "Unable to link Google.", async (req, res) => {
  const google = await googleIdentity(req, res);
  if (!google) return undefined;
  if (await User.exists({ googleId: google.sub, _id: { $ne: req.user._id } })) return fail(res, 409, "That Google account is linked to another customer.");
  const user = await User.findByIdAndUpdate(req.user._id, { $set: { googleId: google.sub } }, { returnDocument: "after" });
  notifySecurity(user, "Google sign-in was linked");
  return res.json(profileOf(user));
});
export const unlinkGoogle = run("Google unlink", "Unable to unlink Google.", async (req, res) => {
  const user = await User.findOneAndUpdate({ _id: req.user._id, passwordSet: { $ne: false } }, { $unset: { googleId: 1 } }, { returnDocument: "after" });
  if (!user) return fail(res, 409, "Set a password first with “Forgot password”, or you could not sign in again.");
  notifySecurity(user, "Google sign-in was removed");
  return res.json(profileOf(user));
});

// ---------- Current session ----------
export const me = run("Session read", "Unable to read your session.", async (req, res) => res.set("Cache-Control", "no-store").json({ user: req.user ? profileOf(await User.findById(req.user._id)) : null, mfaPending: Boolean(req.pendingUser) }));

export const logout = run("Sign-out", "Unable to sign out.", async (req, res) => {
  if (req.session) await Session.deleteOne({ _id: req.session._id });
  clearCookies(res);
  return res.json({ success: true });
});

export const listSessions = run("Session list", "Unable to load your devices.", async (req, res) => {
  const now = new Date();
  const sessions = await Session.find({ userId: req.user._id, mfaPending: false, expiresAt: { $gt: now } }).sort({ lastSeenAt: -1 }).limit(50);
  const history = await LoginEvent.find({ userId: req.user._id }).sort({ at: -1 }).limit(20);
  return res.json({
    sessions: sessions.filter((item) => now - item.lastSeenAt <= item.idleMs).map((item) => ({ _id: item._id, device: item.device, ip: item.ip, method: item.method, createdAt: item.createdAt, lastSeenAt: item.lastSeenAt, current: item._id.equals(req.session._id) })),
    history: history.map(({ _id, outcome, method, ip, device, at }) => ({ _id, outcome, method, ip, device, at })),
  });
});
export const revokeSession = run("Session revoke", "Unable to sign out that device.", async (req, res) => {
  const result = await Session.deleteOne({ _id: req.params.sessionId, userId: req.user._id });
  return result.deletedCount ? res.json({ success: true }) : fail(res, 404, "That device is already signed out.");
});
export const revokeOthers = run("Session revoke", "Unable to sign out other devices.", async (req, res) => {
  await endSessions(req.user._id, { except: req.session._id });
  return res.json({ success: true });
});

export const reauthenticate = run("Confirmation", "Unable to confirm it is you.", async (req, res) => {
  if (await tooManyFailures(req.user.email)) return fail(res, 429, "Too many attempts. Try again in 15 minutes.");
  const user = await User.findById(req.user._id).select("+password");
  if (!user.mfa?.enabled && user.passwordSet === false) return fail(res, 409, "Sign out and sign in with Google again to continue.");
  const ok = user.mfa?.enabled ? await useSecondFactor(user, req.body.code) : typeof req.body.password === "string" && await bcrypt.compare(req.body.password, user.password);
  if (!ok) { await recordLogin(req, { user, outcome: user.mfa?.enabled ? "mfa_failed" : "failed", method: "confirmation" }); return fail(res, 400, user.mfa?.enabled ? "That code is wrong or was already used." : "That password is incorrect."); }
  await Session.updateOne({ _id: req.session._id }, { $set: { verifiedAt: new Date() } });
  return res.json({ success: true });
});

// ---------- Two-step verification ----------
export const setupMfa = run("MFA setup", "Unable to start the setup.", async (req, res) => {
  if (req.user.mfaEnabled) return fail(res, 409, "Two-step verification is already on.");
  const secret = newTotpSecret();
  await User.updateOne({ _id: req.user._id }, { $set: { "mfa.pendingSecret": seal("mfa", secret) } });
  return res.set("Cache-Control", "no-store").json({ secret, uri: totpUri(secret, req.user.email) });
});

function newRecoveryCodes(user) {
  const codes = Array.from({ length: 10 }, () => { const text = crypto.randomBytes(5).toString("hex").toUpperCase(); return `${text.slice(0, 5)}-${text.slice(5)}`; });
  return { codes, hashes: codes.map((code) => recoveryHash(user, code)) };
}

export const enableMfa = run("MFA enable", "Unable to turn on two-step verification.", async (req, res) => {
  const user = await User.findById(req.user._id).select("+mfa.pendingSecret");
  if (user.mfa?.enabled || !user.mfa?.pendingSecret) return fail(res, 409, "Start the setup again.");
  const step = matchTotp(unseal("mfa", user.mfa.pendingSecret), String(req.body.code || "").trim());
  if (step === null) return fail(res, 400, "That code is not right. Check the time on your phone and try the next code.");
  const { codes, hashes } = newRecoveryCodes(user);
  const saved = await User.findOneAndUpdate({ _id: user._id, "mfa.enabled": { $ne: true }, "mfa.pendingSecret": user.mfa.pendingSecret }, { $set: { "mfa.enabled": true, "mfa.secret": user.mfa.pendingSecret, "mfa.recoveryCodes": hashes, "mfa.lastStep": step, "mfa.enabledAt": new Date() }, $unset: { "mfa.pendingSecret": 1 } }, { returnDocument: "after" });
  if (!saved) return fail(res, 409, "Start the setup again.");
  await openSession(req, res, saved, { method: `${req.session.method}+mfa` });
  await endSessions(saved._id, { except: req.session._id });
  notifySecurity(saved, "Two-step verification was turned on");
  return res.set("Cache-Control", "no-store").json({ success: true, recoveryCodes: codes, user: profileOf(saved) });
});
export const renewRecoveryCodes = run("Recovery codes", "Unable to make new codes.", async (req, res) => {
  if (!req.user.mfaEnabled) return fail(res, 409, "Turn on two-step verification first.");
  const { codes, hashes } = newRecoveryCodes(req.user);
  await User.updateOne({ _id: req.user._id }, { $set: { "mfa.recoveryCodes": hashes } });
  notifySecurity(req.user, "New recovery codes were made; the old ones stopped working");
  return res.set("Cache-Control", "no-store").json({ success: true, recoveryCodes: codes });
});
export const disableMfa = run("MFA disable", "Unable to turn off two-step verification.", async (req, res) => {
  if (isStaffRole(req.user.role) && mfaRequired()) return fail(res, 403, "Staff accounts must keep two-step verification on.");
  const user = await User.findByIdAndUpdate(req.user._id, { $unset: { mfa: 1 } }, { returnDocument: "after" });
  notifySecurity(user, "Two-step verification was turned off");
  return res.json(profileOf(user));
});

// ---------- Email verification and passwords ----------
export const sendVerification = run("Verification email", "Unable to send the code.", async (req, res) => {
  if (req.user.isEmailVerified) return res.json({ success: true, message: "Your email is already verified." });
  if (!mailEnabled()) return fail(res, 503, "Verification email is unavailable right now.");
  if (!(await issueCode(verifyKey(req.user.email), req.user.email, "verify_email"))) return fail(res, 429, "Please wait a minute before asking for another code.");
  return res.json({ success: true, message: "We sent a code to your email." });
});
export const verifyEmail = run("Email verification", "Unable to verify your email.", async (req, res) => {
  const attempt = await checkCode(verifyKey(req.user.email), req.body.code);
  if (!attempt) return fail(res, 400, "That code is wrong or has expired.");
  await Promise.all([User.updateOne({ _id: req.user._id }, { $set: { isEmailVerified: true } }), Otp.deleteOne({ _id: attempt._id })]);
  return res.json({ success: true, message: "Email verified." });
});

export const requestReset = run("Password reset request", "Internal server error", async (req, res) => {
  const email = emailOf(req.params.email ?? req.body.email);
  if (!email) return fail(res, 400, "Invalid email address");
  if (!mailEnabled()) return fail(res, 503, "Password reset email is unavailable. Please contact us.");
  if (await User.exists({ email })) await issueCode(email, email, "password_reset");
  // Same answer whether or not the account exists.
  return res.json({ success: true, message: "If that email has an account, a code is on its way." });
});
export const resetPassword = run("Password reset", "Internal server error", async (req, res) => {
  const email = emailOf(req.body.email);
  if (!validPassword(req.body.newPassword)) return fail(res, 400, "New password must be 8 to 72 characters long.");
  const attempt = email && (await checkCode(email, req.body.otp));
  if (!attempt) return fail(res, 400, "Invalid or expired OTP");
  const password = await hashPassword(req.body.newPassword);
  let user;
  await mongoose.connection.transaction(async (session) => {
    if (!(await Otp.findOneAndDelete({ _id: attempt._id }, { session }))) throw new Error("Code already used");
    user = await User.findOneAndUpdate({ email }, { $set: { password, passwordSet: true, isEmailVerified: true, registrationPending: false }, $inc: { tokenVersion: 1 } }, { session, returnDocument: "after" });
    await endSessions(user._id, { session });
  });
  queueEmailSafely({ to: email, template: "password_changed", data: { time: whenText(), url: storeUrl("/forgot-password") } });
  logger.security("Password reset", { userId: String(user._id) });
  return res.json({ success: true, message: "Password updated successfully" });
});
export const changePassword = run("Password change", "Unable to change your password.", async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (typeof currentPassword !== "string" || typeof newPassword !== "string") return fail(res, 400, "Enter your current and new password.");
  if (!validPassword(newPassword)) return fail(res, 400, "The new password must be 8 to 72 characters.");
  if (await tooManyFailures(req.user.email)) return fail(res, 429, "Too many attempts. Try again in 15 minutes.");
  const user = await User.findById(req.user._id).select("+password");
  if (user.passwordSet === false) return fail(res, 409, "Your account has no password yet. Use “Forgot password” to set one.");
  if (!(await bcrypt.compare(currentPassword, user.password))) { await recordLogin(req, { user, outcome: "failed", method: "confirmation" }); return fail(res, 400, "Your current password is incorrect."); }
  user.password = await hashPassword(newPassword);
  user.tokenVersion = (user.tokenVersion ?? 0) + 1; // Signs out every other session.
  await user.save();
  await openSession(req, res, user, { method: req.session.method });
  await endSessions(user._id, { except: req.session._id });
  queueEmailSafely({ to: user.email, template: "password_changed", data: { time: whenText(), url: storeUrl("/forgot-password") } });
  return res.json({ success: true, message: "Password changed." });
});
export { describeDevice };
