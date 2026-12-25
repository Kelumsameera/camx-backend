import express from "express";
import { checkoutOrder, getOrders, getOrderById, getSalesAnalytics, downloadOrdersCsv, updateOrderStatus, getComprehensiveAnalytics, getDashboardStats, getBankTransferConfig, verifyBankTransfer, quoteOrder, collectPayment, cancelOwnOrder, trackOrder, requestReturn, rejectReturn } from "../controllers/orderController.js";
import { allow, requireAuth } from "../middleware/auth.js";
import { checkoutLimiter, posLimiter, quoteLimiter, trackLimiter } from "../middleware/rateLimiter.js";

const orderRouter = express.Router();

orderRouter.post("/quote", quoteLimiter, quoteOrder);
orderRouter.patch("/:orderId/payment/collect", allow("payments"), collectPayment);
orderRouter.post("/track", trackLimiter, trackOrder);
orderRouter.post("/:orderId/return", requireAuth, requestReturn);
orderRouter.patch("/:orderId/return/reject", allow("orders"), rejectReturn);
orderRouter.post("/:orderId/cancel", requireAuth, cancelOwnOrder);
orderRouter.post("/checkout", checkoutLimiter, checkoutOrder);
orderRouter.post("/pos/checkout", allow("pos"), posLimiter, (req, res, next) => {
  req.checkoutChannel = "pos";
  next();
}, checkoutOrder);
orderRouter.get("/", requireAuth, getOrders);

// Admin-protected analytics & export routes
orderRouter.get("/analytics/sales", allow("reports"), getSalesAnalytics);
orderRouter.get("/analytics/comprehensive", allow("reports"), getComprehensiveAnalytics);
orderRouter.get("/analytics/dashboard", allow("reports"), getDashboardStats);
orderRouter.get("/download", allow("orders"), downloadOrdersCsv);
orderRouter.get("/bank-transfer/config", getBankTransferConfig);
orderRouter.patch("/:orderId/bank-transfer/verify", allow("payments"), verifyBankTransfer);

orderRouter.get("/:orderId", requireAuth, getOrderById);
orderRouter.put("/:orderId", allow("orders"), updateOrderStatus);

export default orderRouter;
