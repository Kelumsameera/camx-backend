import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import User from "../models/User.js";
import logger from "../utils/logger.js";

// Helper to check admin status
export function isAdmin(req) {
  return Boolean(req.user && req.user.role === "admin" && !req.user.isBlocked);
}

// Universal authentication middleware
export async function authenticate(req, res, next) {
  try {
    const authHeader = req.header("Authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return next();
    }

    const token = authHeader.replace("Bearer ", "").trim();
    if (!token) {
      return next();
    }

    const secretKey = process.env.SECRET_KEY;
    if (!secretKey) {
      logger.error("SECRET_KEY environment variable is not defined");
      return res.status(500).json({ success: false, message: "Server configuration error" });
    }

    let decoded;
    try { decoded = jwt.verify(token, secretKey, { algorithms: ["HS256"] }); }
    catch { return res.status(401).json({ success: false, message: "Invalid or expired token" }); }
    if (typeof decoded !== "object" || typeof decoded.email !== "string") return res.status(401).json({ message: "Invalid token identity" });
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ success: false, message: "Authentication temporarily unavailable" });
    const dbUser = await User.findOne({ email: decoded.email.toLowerCase() }).select("-password");
    if (!dbUser) return res.status(401).json({ message: "User account not found" });
    if (dbUser.isBlocked) return res.status(403).json({ message: "Account is blocked. Contact admin." });
    if ((decoded.tokenVersion ?? 0) !== (dbUser.tokenVersion ?? 0)) return res.status(401).json({ message: "Session expired. Please log in again." });
    req.user = { _id: dbUser._id, id: dbUser._id, email: dbUser.email, firstName: dbUser.firstName, lastName: dbUser.lastName, role: dbUser.role, isEmailVerified: dbUser.isEmailVerified, isBlocked: dbUser.isBlocked, image: dbUser.image };
    return next();
  } catch (error) {
    logger.error("Authentication middleware error", error);
    return res.status(503).json({ success: false, message: "Authentication temporarily unavailable" });
  }
}

// Require authenticated user
export function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized: Authentication required",
    });
  }
  if (req.user.isBlocked) {
    return res.status(403).json({
      success: false,
      message: "Account is blocked. Contact admin.",
    });
  }
  next();
}

// Require admin user
export function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized: Authentication required",
    });
  }
  if (req.user.role !== "admin") {
    return res.status(403).json({
      success: false,
      message: "Forbidden: Admin privileges required",
    });
  }
  if (req.user.isBlocked) {
    return res.status(403).json({
      success: false,
      message: "Account is blocked. Contact admin.",
    });
  }
  next();
}

export default { authenticate, requireAuth, requireAdmin, isAdmin };
