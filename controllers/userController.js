import crypto from "node:crypto";
import mongoose from "mongoose";
import User from "../models/User.js";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import axios from "axios";
import dotenv from "dotenv";
import { mailEnabled, sendMail } from "../utils/mailer.js";
import { sanitizeText } from "../utils/xssSanitizer.js";
import Otp from "../models/otp.js";
import logger from "../utils/logger.js";
import { isValidEmail, parsePagination } from "../middleware/validate.js";
import { isAdmin } from "../middleware/auth.js";

dotenv.config();

// Export isAdmin for controller backwards-compatibility
export { isAdmin };

export function signToken(user) {
  const { _id: id, email, firstName, lastName, role, isEmailVerified, image } = user;
  return jwt.sign({ tokenVersion: user.tokenVersion ?? 0, id, email, firstName, lastName, role, isEmailVerified, image }, process.env.SECRET_KEY, { expiresIn: "24h" });
}

// Compared when no account exists so response time does not reveal registered emails.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 10);

// =========================
// REGISTER / CREATE USER (CAMX-001)
// =========================
export async function createUser(req, res) {
  try {
    const { email, firstName, lastName, password } = req.body;

    // Validate required fields
    if (!email || !firstName || !lastName || !password) {
      return res.status(400).json({
        success: false,
        message: "Email, first name, last name, and password are required.",
      });
    }

    if (typeof firstName !== "string" || typeof lastName !== "string" || !sanitizeText(firstName) || !sanitizeText(lastName) || firstName.length > 80 || lastName.length > 80) {
      return res.status(400).json({ success: false, message: "Please provide a valid name." });
    }

    if (!isValidEmail(email)) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid email address.",
      });
    }

    if (typeof password !== "string" || password.length < 8 || password.length > 72) {
      return res.status(400).json({
        success: false,
        message: "Password must be 8 to 72 characters long.",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();

    // Check existing user
    const existingUser = await User.findOne({ email: normalizedEmail });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: "A user with this email already exists.",
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    // SECURITY: Force role to 'customer'. Ignore any client-supplied role, isAdmin, or permissions
    const user = new User({
      email: normalizedEmail,
      firstName: sanitizeText(firstName),
      lastName: sanitizeText(lastName),
      password: hashedPassword,
      role: "customer", // Strict default role (CAMX-001)
      isBlocked: false,
      isEmailVerified: false,
    });

    await user.save();

    logger.info("New user registered successfully", { email: normalizedEmail });
    if (mailEnabled()) issueCode(verifyKey(normalizedEmail), normalizedEmail, "Welcome to CAMX.lk - verify your email", "Thanks for registering. Your verification code is").catch((error) => logger.error("Welcome email failed", error));

    return res.status(201).json({
      success: true,
      message: "User created successfully",
    });
  } catch (error) {
    logger.error("Error creating user", error);
    return res.status(500).json({
      success: false,
      message: "Error creating user",
    });
  }
}

// =========================
// LOGIN USER (CAMX-011, CAMX-012)
// =========================
export async function loginUser(req, res) {
  try {
    const { email, password } = req.body;

    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required.",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();

    // Must explicitly select password because select: false is on schema
    const user = await User.findOne({ email: normalizedEmail }).select("+password");

    // Same answer for an unknown email and a wrong password.
    const isPasswordCorrect = await bcrypt.compare(password, user?.password || DUMMY_HASH);
    if (!user || !isPasswordCorrect) {
      logger.security("Failed login attempt", { email: normalizedEmail });
      return res.status(401).json({ success: false, message: "Incorrect email or password." });
    }

    if (user.isBlocked) {
      logger.security("Blocked user login attempt", { email: normalizedEmail });
      return res.status(403).json({
        success: false,
        message: "User is blocked. Contact admin.",
      });
    }

    const token = signToken(user);

    logger.info("User logged in successfully", { email: normalizedEmail, role: user.role });

    return res.status(200).json({
      success: true,
      message: "Login successful",
      token,
      role: user.role,
    });
  } catch (error) {
    logger.error("Login error", error);
    return res.status(500).json({
      success: false,
      message: "Login failed",
    });
  }
}

// =========================
// GOOGLE LOGIN (CAMX-012)
// =========================
export async function googleLogin(req, res) {
  try {
    const { token: googleToken } = req.body;

    if (typeof googleToken !== "string" || !googleToken) {
      return res.status(400).json({
        success: false,
        message: "Google token is required",
      });
    }

    // Only accept tokens Google issued to this app; otherwise a token from any other site would work.
    if (process.env.GOOGLE_CLIENT_ID) {
      const { data: info } = await axios.get("https://oauth2.googleapis.com/tokeninfo", { params: { access_token: googleToken }, timeout: 10000 });
      if (info.aud !== process.env.GOOGLE_CLIENT_ID) {
        logger.security("Google token issued to another application", {});
        return res.status(401).json({ success: false, message: "Google login failed" });
      }
    } else logger.warn("GOOGLE_CLIENT_ID is not set: Google token audience is not verified");

    // Get Google profile
    const response = await axios.get("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${googleToken}` },
      timeout: 10000,
    });

    const googleData = response.data;
    if (!googleData?.email || ![true, "true"].includes(googleData.email_verified)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Google user data",
      });
    }

    const normalizedEmail = googleData.email.trim().toLowerCase();
    let user = await User.findOne({ email: normalizedEmail });

    // If user doesn't exist, create customer
    if (!user) {
      const randomPassword = crypto.randomBytes(32).toString("hex");
      const hashedPassword = await bcrypt.hash(randomPassword, 10);

      user = new User({
        email: normalizedEmail,
        firstName: googleData.given_name || "Google",
        lastName: googleData.family_name || "User",
        password: hashedPassword,
        role: "customer", // Strict default role
        image: googleData.picture || "default-profile-picture.jpg",
        isEmailVerified: true,
      });

      await user.save();
    }

    if (user.isBlocked) {
      logger.security("Blocked user Google login attempt", { email: normalizedEmail });
      return res.status(403).json({
        success: false,
        message: "User is blocked. Contact admin.",
      });
    }

    // Whoever registered this address with a password never proved they own it. Google just did,
    // so that password (and any session it opened) must stop working.
    if (!user.isEmailVerified) {
      user = await User.findByIdAndUpdate(user._id, { $set: { isEmailVerified: true, password: await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10) }, $inc: { tokenVersion: 1 } }, { returnDocument: "after" });
    }

    const token = signToken(user);

    return res.status(200).json({
      success: true,
      message: "Login successful",
      token,
      role: user.role,
    });
  } catch (error) {
    logger.error("Google Login Error", new Error(error.message)); // The original error carries the access token.
    if ([400, 401].includes(error.response?.status)) return res.status(401).json({ success: false, message: "Google login failed" });
    return res.status(500).json({
      success: false,
      message: "Google login failed",
    });
  }
}

async function issueCode(key, email, subject, purpose) {
  const code = crypto.randomInt(100000, 1000000).toString();
  const otp = crypto.createHmac("sha256", process.env.SECRET_KEY).update(`${key}:${code}`).digest("hex");
  const saved = await Otp.findOneAndUpdate({ email: key }, { $set: { otp, attempts: 0, createdAt: new Date() } }, { upsert: true, returnDocument: "after", timestamps: false, overwriteImmutable: true });
  try { await sendMail({ to: email, subject, text: `${purpose}: ${code}. This code expires in 10 minutes.` }); }
  catch (error) { await Otp.deleteOne({ _id: saved._id }); throw error; }
}

// Verification codes use their own key so they can never be used to reset a password.
const verifyKey = (email) => `verify:${email}`;

export async function sendVerification(req, res) {
  if (req.user.isEmailVerified) return res.json({ success: true, message: "Your email is already verified." });
  if (!mailEnabled()) return res.status(503).json({ success: false, message: "Verification email is unavailable right now." });
  try {
    const key = verifyKey(req.user.email);
    if (await Otp.exists({ email: key, createdAt: { $gt: new Date(Date.now() - 60000) } })) return res.status(429).json({ success: false, message: "Please wait a minute before asking for another code." });
    await issueCode(key, req.user.email, "Verify your CAMX.lk email", "Your verification code is");
    return res.json({ success: true, message: "We sent a code to your email." });
  } catch (error) { logger.error("Verification email failed", error); return res.status(500).json({ success: false, message: "Unable to send the code." }); }
}

export async function verifyEmail(req, res) {
  const { code } = req.body;
  if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) return res.status(400).json({ success: false, message: "Enter the 6-digit code." });
  try {
    const key = verifyKey(req.user.email);
    const attempt = await Otp.findOneAndUpdate({ email: key, createdAt: { $gt: new Date(Date.now() - 600000) }, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } }, { returnDocument: "after" }).select("+otp");
    const hash = crypto.createHmac("sha256", process.env.SECRET_KEY).update(`${key}:${code.trim()}`).digest("hex");
    if (!attempt || attempt.otp !== hash) return res.status(400).json({ success: false, message: "That code is wrong or has expired." });
    await Promise.all([User.updateOne({ _id: req.user._id }, { $set: { isEmailVerified: true } }), Otp.deleteOne({ _id: attempt._id })]);
    return res.json({ success: true, message: "Email verified." });
  } catch (error) { logger.error("Email verification failed", error); return res.status(500).json({ success: false, message: "Unable to verify your email." }); }
}

// =========================
// SEND OTP
// =========================
export async function sendOtp(req, res) {
  try {
    const email = req.params.email?.trim().toLowerCase();

    if (!isValidEmail(email)) {
      return res.status(400).json({ success: false, message: "Invalid email address" });
    }

    if (!mailEnabled()) return res.status(503).json({ message: "Password reset email is unavailable. Please contact us." });
    // Same answer whether or not the account exists.
    const sent = { success: true, message: "If that email has an account, a code is on its way." };
    if (!(await User.exists({ email }))) return res.json(sent);
    if (await Otp.exists({ email, createdAt: { $gt: new Date(Date.now() - 60000) } })) return res.json(sent);
    await issueCode(email, email, "Your CAMX OTP Code", "Your password reset code is");
    return res.json(sent);
  } catch (error) {
    logger.error("Error in sendOtp", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

// =========================
// VALIDATE OTP & UPDATE PASSWORD
// =========================
export async function validateOTPAndUpdatePassword(req, res) {
  try {
    const { email, otp, newPassword } = req.body;

    if (!email || !otp || !newPassword) {
      return res.status(400).json({ success: false, message: "Email, OTP, and new password are required." });
    }

    if (typeof newPassword !== "string" || newPassword.length < 8) {
      return res.status(400).json({ success: false, message: "New password must be 8 to 72 characters long." });
    }

    if (!isValidEmail(email) || typeof otp !== "string" || !/^\d{6}$/.test(otp.trim()) || newPassword.length > 72) return res.status(400).json({ message: "Invalid reset details." });
    const normalizedEmail = email.trim().toLowerCase();
    const otpHash = crypto.createHmac("sha256", process.env.SECRET_KEY).update(`${normalizedEmail}:${otp.trim()}`).digest("hex");
    const cutoff = new Date(Date.now() - 600000);
    // Every valid-shaped attempt consumes one of the five account attempts.
    const attempt = await Otp.findOneAndUpdate({ email: normalizedEmail, createdAt: { $gt: cutoff }, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } }, { returnDocument: "after" }).select("+otp");
    if (!attempt || attempt.otp !== otpHash) return res.status(400).json({ message: "Invalid or expired OTP" });
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const consumed = await Otp.findOneAndDelete({ _id: attempt._id, otp: otpHash, createdAt: { $gt: new Date(Date.now() - 600000) } }, { session });
        if (!consumed) { const error = new Error("Invalid or expired OTP"); error.statusCode = 400; throw error; }
        const changed = await User.updateOne({ email: normalizedEmail }, { $set: { password: hashedPassword, isEmailVerified: true }, $inc: { tokenVersion: 1 } }, { session });
        if (changed.matchedCount !== 1) throw new Error("Reset account unavailable");
      });
    } finally { await session.endSession(); }

    logger.info("Password reset successful", { email: normalizedEmail });

    return res.status(200).json({ success: true, message: "Password updated successfully" });
  } catch (error) {
    logger.error("Error in validateOTPAndUpdatePassword", error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Internal server error" });
  }
}

// =========================
// GET ALL USERS (ADMIN) (CAMX-011, CAMX-025)
// =========================
export async function getAllUsers(req, res) {
  if (!isAdmin(req)) {
    return res.status(403).json({
      success: false,
      message: "Access denied",
    });
  }

  try {
    const { page, limit, skip } = parsePagination(req, 20, 100);

    // Password hashes are automatically excluded via select: false on schema
    const users = await User.find().sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit);
    const totalUsers = await User.countDocuments();

    if (req.query.paginated === "true") return res.json({ users, page, limit, total: totalUsers, totalPages: Math.ceil(totalUsers / limit) });
    return res.status(200).json(users);
  } catch (error) {
    logger.error("Error fetching users", error);
    return res.status(500).json({
      success: false,
      message: "Error fetching users",
    });
  }
}

// =========================
// UPDATE USER STATUS (ADMIN) (CAMX-014)
// =========================
export async function updateUserStatus(req, res) {
  if (!isAdmin(req)) {
    return res.status(403).json({
      success: false,
      message: "Access denied",
    });
  }

  const email = req.params.email?.trim().toLowerCase();
  const { isBlocked } = req.body;

  if (typeof isBlocked !== "boolean") {
    return res.status(400).json({
      success: false,
      message: "isBlocked boolean value is required",
    });
  }

  // Prevent admin from blocking themselves
  if (req.user.email?.toLowerCase() === email) {
    return res.status(400).json({
      success: false,
      message: "Admin cannot block/unblock themselves",
    });
  }

  try {
    const result = await User.updateOne({ email }, { $set: { isBlocked: Boolean(isBlocked) } });

    if (result.matchedCount === 0) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    logger.security("User block status updated by admin", { targetEmail: email, isBlocked });

    return res.status(200).json({
      success: true,
      message: "User status updated successfully",
    });
  } catch (error) {
    logger.error("Error updating user status", error);
    return res.status(500).json({
      success: false,
      message: "Error updating user status",
    });
  }
}
