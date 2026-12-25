import User from "../models/User.js";
import { ROLES, STAFF_ROLES } from "../config/permissions.js";
import { parsePagination } from "../middleware/validate.js";
import { endSessions } from "../utils/sessions.js";
import { notifySecurity } from "./authController.js";
import logger from "../utils/logger.js";

export async function getAllUsers(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req, 20, 100);
    const filter = req.query.staff === "true" ? { role: { $in: STAFF_ROLES } } : {};
    const users = await User.find(filter).select("-addresses -googleId").sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit);
    if (req.query.paginated !== "true") return res.json(users);
    const total = await User.countDocuments(filter);
    return res.json({ users, page, limit, total, totalPages: Math.ceil(total / limit) });
  } catch (error) { logger.error("Error fetching users", error); return res.status(500).json({ success: false, message: "Error fetching users" }); }
}

const targetOf = (req) => req.params.email?.trim().toLowerCase();

export async function updateUserStatus(req, res) {
  const email = targetOf(req);
  const { isBlocked } = req.body;
  if (typeof isBlocked !== "boolean") return res.status(400).json({ success: false, message: "isBlocked boolean value is required" });
  if (req.user.email === email) return res.status(400).json({ success: false, message: "You cannot block your own account." });
  try {
    const user = await User.findOneAndUpdate({ email }, { $set: { isBlocked } });
    if (!user) return res.status(404).json({ success: false, message: "User not found" });
    if (isBlocked) await endSessions(user._id);
    logger.security("User block status updated by admin", { target: String(user._id), isBlocked });
    return res.json({ success: true, message: "User status updated successfully" });
  } catch (error) { logger.error("Error updating user status", error); return res.status(500).json({ success: false, message: "Error updating user status" }); }
}

export async function updateUserRole(req, res) {
  const email = targetOf(req);
  const { role } = req.body;
  if (!ROLES.includes(role) || role === "user") return res.status(400).json({ success: false, message: "Choose a valid role." });
  // Admins cannot demote themselves, so at least one admin always remains.
  if (req.user.email === email) return res.status(400).json({ success: false, message: "You cannot change your own role." });
  try {
    const user = await User.findOneAndUpdate({ email, registrationPending: { $ne: true }, ...(role === "customer" ? {} : { isEmailVerified: true }) }, { $set: { role }, $inc: { tokenVersion: 1 } }, { returnDocument: "after", runValidators: true });
    if (!user) return res.status(404).json({ success: false, message: "No account with a verified email matches." });
    await endSessions(user._id); // The new access applies from the next sign-in.
    logger.security("User role changed", { target: String(user._id), role, by: String(req.user._id) });
    notifySecurity(user, `Your account role was changed to ${role}`);
    return res.json({ success: true, message: `${email} is now ${role}.`, role });
  } catch (error) { logger.error("Role change failed", error); return res.status(500).json({ success: false, message: "Unable to change the role." }); }
}
