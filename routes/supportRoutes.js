import express from "express";
import * as support from "../controllers/supportController.js";
import { allow, requireAuth } from "../middleware/auth.js";
import { contactLimiter, quoteLimiter } from "../middleware/rateLimiter.js";
import { MAX_FILE } from "../utils/ticketFiles.js";

const router = express.Router();
router.route("/tickets").post(contactLimiter, support.createTicket).get(allow("support"), support.listTickets);
router.get("/mine", requireAuth, support.myTickets);
router.route("/replies").get(allow("support"), support.readReplies).put(allow("orders"), support.saveReplies);
router.get("/agents", allow("support"), support.listAgents);
router.route("/tickets/:number").get(quoteLimiter, support.readTicket).patch(allow("support"), support.updateTicket);
router.post("/tickets/:number/messages", quoteLimiter, support.reply);
router.post("/tickets/:number/files", quoteLimiter, express.raw({ type: () => true, limit: MAX_FILE + 1024 }), support.attach);
router.get("/tickets/:number/files/:fileId", quoteLimiter, support.download);
router.post("/tickets/:number/resolve", quoteLimiter, support.resolveOwn);
router.post("/tickets/:number/claim", allow("support"), support.moveClaim);
export default router;
