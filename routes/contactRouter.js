import express from "express";
import { createContact, getAllContacts, getContactById, markAsReplied, toggleHiddenContact, deleteContact, restoreContact } from "../controllers/contactController.js";
import { allow } from "../middleware/auth.js";
import { contactLimiter } from "../middleware/rateLimiter.js";

const contactRouter = express.Router();

// Public
contactRouter.post("/", contactLimiter, createContact);

// Admin only
contactRouter.get("/admin/all", allow("support"), getAllContacts);
contactRouter.get("/admin/:contactId", allow("support"), getContactById);
contactRouter.patch("/admin/replied/:contactId", allow("support"), markAsReplied);
contactRouter.patch("/admin/hide/:contactId", allow("support"), toggleHiddenContact);
contactRouter.delete("/admin/:contactId", allow("support"), deleteContact);
contactRouter.patch("/admin/restore/:contactId", allow("support"), restoreContact);

export default contactRouter;
