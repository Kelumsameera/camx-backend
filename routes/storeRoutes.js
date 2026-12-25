import express from "express";
import { requireAdmin } from "../middleware/auth.js";
import { contactLimiter } from "../middleware/rateLimiter.js";
import { validateObjectId } from "../middleware/validate.js";
import { listCoupons, createCoupon, updateCoupon, deleteCoupon } from "../controllers/couponController.js";
import { auditLog, inventoryLog } from "../controllers/logController.js";
import { getSettings, updateSettings, subscribe, listSubscribers } from "../controllers/storeController.js";

export const couponRouter = express.Router();
couponRouter.use(requireAdmin);
couponRouter.route("/").get(listCoupons).post(createCoupon);
couponRouter.route("/:id").all(validateObjectId("id")).put(updateCoupon).delete(deleteCoupon);

export const settingsRouter = express.Router();
settingsRouter.route("/").get(getSettings).put(requireAdmin, updateSettings);

export const logRouter = express.Router();
logRouter.use(requireAdmin);
logRouter.get("/audit", auditLog);
logRouter.get("/inventory", inventoryLog);

export const newsletterRouter = express.Router();
newsletterRouter.route("/").post(contactLimiter, subscribe).get(requireAdmin, listSubscribers);
