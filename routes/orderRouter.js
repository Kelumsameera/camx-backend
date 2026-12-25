import express from "express";
import { checkoutOrder, getOrders, getOrderById, getSalesAnalytics, downloadOrdersCsv, updateOrderStatus, getComprehensiveAnalytics, getDashboardStats, getBankTransferConfig, verifyBankTransfer, quoteOrder, collectPayment, cancelOwnOrder, trackOrder, requestReturn, rejectReturn } from "../controllers/orderController.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";
import { checkoutLimiter, posLimiter, quoteLimiter, trackLimiter } from "../middleware/rateLimiter.js";

const orderRouter = express.Router();

orderRouter.post("/quote", quoteLimiter, quoteOrder);
orderRouter.patch("/:orderId/payment/collect", requireAdmin, collectPayment);
orderRouter.post("/track", trackLimiter, trackOrder);
orderRouter.post("/:orderId/return", requireAuth, requestReturn);
orderRouter.patch("/:orderId/return/reject", requireAdmin, rejectReturn);
orderRouter.post("/:orderId/cancel", requireAuth, cancelOwnOrder);
orderRouter.post("/checkout", checkoutLimiter, checkoutOrder);
orderRouter.post("/pos/checkout", requireAdmin, posLimiter, (req, res, next) => {
  req.checkoutChannel = "pos";
  next();
}, checkoutOrder);
orderRouter.get("/", getOrders);

// Admin-protected analytics & export routes
orderRouter.get("/analytics/sales", requireAdmin, getSalesAnalytics);
orderRouter.get("/analytics/comprehensive", requireAdmin, getComprehensiveAnalytics);
orderRouter.get("/analytics/dashboard", requireAdmin, getDashboardStats);
orderRouter.get("/download", requireAdmin, downloadOrdersCsv);
orderRouter.get("/bank-transfer/config", getBankTransferConfig);
orderRouter.patch("/:orderId/bank-transfer/verify", requireAdmin, verifyBankTransfer);

orderRouter.get("/:orderId", getOrderById);
orderRouter.put("/:orderId", requireAdmin, updateOrderStatus);

export default orderRouter;
