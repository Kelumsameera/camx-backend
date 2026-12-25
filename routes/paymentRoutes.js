import express from "express";
import { paymentMethods, payhereNotify, startPayhere } from "../controllers/paymentController.js";
import { checkoutLimiter } from "../middleware/rateLimiter.js";

const paymentRouter = express.Router();
paymentRouter.get("/methods", paymentMethods);
paymentRouter.post("/payhere/start", checkoutLimiter, startPayhere);
paymentRouter.post("/payhere/notify", payhereNotify);

export default paymentRouter;
