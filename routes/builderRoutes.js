import express from "express";
import * as builder from "../controllers/builderController.js";
import { allow } from "../middleware/auth.js";

const builderRouter = express.Router();
builderRouter.get("/", builder.readBuilder);
builderRouter.route("/setup").all(allow("catalogue")).get(builder.readSetup).put(builder.saveSetup);
builderRouter.get("/parts/:slot", builder.builderParts);
builderRouter.post("/check", builder.checkParts);
export default builderRouter;
