import express from "express";
import * as emails from "../controllers/emailController.js";
import { allow } from "../middleware/auth.js";
import { validateObjectId } from "../middleware/validate.js";

const emailRouter = express.Router();
emailRouter.use(allow("emails"));
emailRouter.get("/", emails.listEmails);
emailRouter.post("/test", emails.sendTest);
emailRouter.post("/check", emails.checkMail);
emailRouter.post("/:id/retry", validateObjectId("id"), emails.retryEmail);
emailRouter.post("/:id/cancel", validateObjectId("id"), emails.cancelEmail);
emailRouter.get("/templates", emails.listTemplates);
emailRouter.post("/templates/:key/preview", emails.previewTemplate);
emailRouter.route("/templates/:key").put(emails.saveTemplate).delete(emails.resetTemplate);
export default emailRouter;
