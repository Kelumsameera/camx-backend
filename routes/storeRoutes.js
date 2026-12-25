import express from "express";
import { allow } from "../middleware/auth.js";
import { contactLimiter } from "../middleware/rateLimiter.js";
import { validateObjectId } from "../middleware/validate.js";
import { listCoupons, createCoupon, updateCoupon, deleteCoupon } from "../controllers/couponController.js";
import { auditLog, inventoryLog } from "../controllers/logController.js";
import { getBusiness, getSettings, updateBusiness, updateSettings, subscribe, listSubscribers } from "../controllers/storeController.js";

export const couponRouter = express.Router();
couponRouter.use(allow("marketing"));
couponRouter.route("/").get(listCoupons).post(createCoupon);
couponRouter.route("/:id").all(validateObjectId("id")).put(updateCoupon).delete(deleteCoupon);

export const settingsRouter = express.Router();
settingsRouter.route("/").get(getSettings).put(allow("content"), updateSettings);
settingsRouter.route("/business").get(allow("orders.read"), getBusiness).put(allow("settings"), updateBusiness);

export const logRouter = express.Router();
logRouter.get("/audit", allow("logs"), auditLog);
logRouter.get("/inventory", allow("inventory"), inventoryLog);

export const newsletterRouter = express.Router();
newsletterRouter.route("/").post(contactLimiter, subscribe).get(allow("marketing"), listSubscribers);
