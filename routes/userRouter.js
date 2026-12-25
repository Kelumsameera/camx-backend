import express from "express";
import * as auth from "../controllers/authController.js";
import { getAllUsers, updateUserRole, updateUserStatus } from "../controllers/userController.js";
import { setStaffLocation } from "../controllers/locationController.js";
import { getProfile, updateProfile, saveAddress, deleteAddress, getBag, saveBag, deleteAccount } from "../controllers/accountController.js";
import { validateObjectId } from "../middleware/validate.js";
import { allow, requireAuth, requireRecentAuth } from "../middleware/auth.js";
import { authLimiter, codeLimiter } from "../middleware/rateLimiter.js";

const userRouter = express.Router();

// Signing in and out
userRouter.post("/", authLimiter, auth.register);
userRouter.post("/register/confirm", authLimiter, auth.confirmRegistration);
userRouter.post("/login", authLimiter, auth.login);
userRouter.post("/mfa/verify", authLimiter, auth.verifyMfa);
userRouter.get("/google/nonce", codeLimiter, auth.googleNonce);
userRouter.post("/google-login", authLimiter, auth.googleLogin);
userRouter.post("/otp/:email", authLimiter, auth.requestReset);
userRouter.post("/reset-password", authLimiter, auth.resetPassword);
userRouter.get("/me", auth.me);
userRouter.post("/logout", auth.logout);

// The signed-in user's own account
userRouter.get("/profile", requireAuth, getProfile);
userRouter.put("/profile", requireAuth, updateProfile);
userRouter.put("/password", requireAuth, authLimiter, auth.changePassword);
userRouter.post("/reauth", requireAuth, authLimiter, auth.reauthenticate);
userRouter.get("/sessions", requireAuth, auth.listSessions);
userRouter.delete("/sessions", requireAuth, auth.revokeOthers);
userRouter.delete("/sessions/:sessionId", requireAuth, validateObjectId("sessionId"), auth.revokeSession);
userRouter.post("/mfa/setup", requireAuth, requireRecentAuth, auth.setupMfa);
userRouter.post("/mfa/enable", requireAuth, codeLimiter, auth.enableMfa);
userRouter.post("/mfa/recovery-codes", requireAuth, requireRecentAuth, auth.renewRecoveryCodes);
userRouter.post("/mfa/disable", requireAuth, requireRecentAuth, auth.disableMfa);
userRouter.post("/google-link", requireAuth, requireRecentAuth, auth.linkGoogle);
userRouter.delete("/google-link", requireAuth, requireRecentAuth, auth.unlinkGoogle);
userRouter.post("/addresses", requireAuth, saveAddress);
userRouter.put("/addresses/:addressId", requireAuth, validateObjectId("addressId"), saveAddress);
userRouter.delete("/addresses/:addressId", requireAuth, validateObjectId("addressId"), deleteAddress);
userRouter.post("/verify-email/send", requireAuth, authLimiter, auth.sendVerification);
userRouter.post("/verify-email", requireAuth, authLimiter, auth.verifyEmail);
userRouter.post("/delete-account", requireAuth, requireRecentAuth, authLimiter, deleteAccount);
userRouter.get("/bag", requireAuth, getBag);
userRouter.put("/bag", requireAuth, saveBag);

// Administration
userRouter.get("/all", allow("customers.read"), getAllUsers);
userRouter.put("/status/:email", allow("customers.manage"), requireRecentAuth, updateUserStatus);
userRouter.put("/location/:email", allow("staff"), setStaffLocation);
userRouter.put("/role/:email", allow("staff"), requireRecentAuth, updateUserRole);

export default userRouter;
