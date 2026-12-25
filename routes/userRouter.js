import express from "express";
import { createUser, loginUser, googleLogin, getAllUsers, updateUserStatus, sendOtp, sendVerification, verifyEmail, validateOTPAndUpdatePassword } from "../controllers/userController.js";
import { getProfile, updateProfile, changePassword, saveAddress, deleteAddress, getBag, saveBag, deleteAccount } from "../controllers/accountController.js";
import { validateObjectId } from "../middleware/validate.js";
import { requireAuth, requireAdmin } from "../middleware/auth.js";
import { authLimiter } from "../middleware/rateLimiter.js";

const userRouter = express.Router();

// ======================================
// AUTH
// ======================================

userRouter.post("/", authLimiter, createUser);
userRouter.post("/login", authLimiter, loginUser);
userRouter.post("/google-login", authLimiter, googleLogin);

// ======================================
// ACCOUNT (always the signed-in user)
// ======================================

userRouter.get("/profile", requireAuth, getProfile);
userRouter.put("/profile", requireAuth, updateProfile);
userRouter.put("/password", requireAuth, authLimiter, changePassword);
userRouter.post("/addresses", requireAuth, saveAddress);
userRouter.put("/addresses/:addressId", requireAuth, validateObjectId("addressId"), saveAddress);
userRouter.delete("/addresses/:addressId", requireAuth, validateObjectId("addressId"), deleteAddress);
userRouter.post("/verify-email/send", requireAuth, authLimiter, sendVerification);
userRouter.post("/verify-email", requireAuth, authLimiter, verifyEmail);
userRouter.post("/delete-account", requireAuth, authLimiter, deleteAccount);
userRouter.get("/bag", requireAuth, getBag);
userRouter.put("/bag", requireAuth, saveBag);

// OTP & Password Reset
userRouter.post("/otp/:email", authLimiter, sendOtp);
userRouter.post("/reset-password", authLimiter, validateOTPAndUpdatePassword);

// ======================================
// ADMIN
// ======================================

userRouter.get("/all", requireAdmin, getAllUsers);
userRouter.put("/status/:email", requireAdmin, updateUserStatus);

export default userRouter;
