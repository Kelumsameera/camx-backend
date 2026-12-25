import express from "express";
import * as content from "../controllers/contentController.js";
import { allow } from "../middleware/auth.js";
import { validateObjectId } from "../middleware/validate.js";

const router = express.Router();
const edit = allow("content");
router.get("/", edit, content.listContent);
router.route("/media").get(edit, content.listMedia).post(edit, content.addMedia);
router.delete("/media/:id", edit, validateObjectId("id"), content.removeMedia);
router.route("/preview").get(content.checkPreview).post(edit, content.createPreview);
router.get("/:key", content.publicContent);
router.get("/:key/edit", edit, content.readContent);
router.put("/:key/draft", edit, content.saveDraft);
router.post("/:key/discard", edit, content.discardDraft);
router.post("/:key/publish", edit, content.publishDraft);
router.get("/:key/revisions/:number", edit, content.readRevision);
router.post("/:key/revisions/:number/restore", edit, content.rollback);
export default router;
