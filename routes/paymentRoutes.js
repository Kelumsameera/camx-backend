import express from "express";
import { paymentMethods, payhereNotify, startPayhere } from "../controllers/paymentController.js";
import * as money from "../controllers/refundController.js";
import { allow, requireRecentAuth } from "../middleware/auth.js";
import { checkoutLimiter } from "../middleware/rateLimiter.js";

const paymentRouter = express.Router();
paymentRouter.get("/methods", paymentMethods);
paymentRouter.post("/payhere/start", checkoutLimiter, startPayhere);
paymentRouter.post("/payhere/notify", payhereNotify);

paymentRouter.get("/transactions", allow("payments"), money.listTransactions);
paymentRouter.get("/refunds", allow("payments"), money.listRefunds);
paymentRouter.get("/orders/:orderId", allow("orders.read"), money.orderPayments);
paymentRouter.post("/orders/:orderId/reconcile", allow("payments"), money.reconcile);
paymentRouter.post("/orders/:orderId/refunds", allow("refunds.request"), money.requestRefund);
paymentRouter.post("/refunds/:refundId/approve", allow("refunds.approve"), requireRecentAuth, money.approveRefund);
paymentRouter.post("/refunds/:refundId/complete", allow("refunds.approve"), requireRecentAuth, money.completeRefund);
paymentRouter.post("/refunds/:refundId/reject", allow("refunds.approve"), money.rejectRefund);
export default paymentRouter;
