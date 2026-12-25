import express from "express";
import * as quotes from "../controllers/quoteController.js";
import { allow, requireAuth } from "../middleware/auth.js";
import { contactLimiter, trackLimiter } from "../middleware/rateLimiter.js";

const router = express.Router();
router.post("/", contactLimiter, quotes.requestQuote);
router.get("/", allow("orders"), quotes.listQuotes);
router.get("/mine", requireAuth, quotes.myQuotes);
router.get("/:number", trackLimiter, quotes.readQuote);
router.post("/:number/answer", trackLimiter, quotes.answerQuote);
router.put("/:number", allow("orders"), quotes.saveQuote);
router.post("/:number/close", allow("orders"), quotes.closeQuote);
router.post("/:number/order", allow("orders"), quotes.orderFromQuote);
export default router;
