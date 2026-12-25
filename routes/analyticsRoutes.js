import express from "express";
import { getGoogleAnalyticsData } from "../controllers/analyticsController.js";
import { allow } from "../middleware/auth.js";

const analyticsRouter = express.Router();

analyticsRouter.get("/google-analytics", allow("reports"), getGoogleAnalyticsData);

export default analyticsRouter;
