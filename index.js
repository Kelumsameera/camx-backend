import builderRouter from "./routes/builderRoutes.js";
import { connectionOptions, resolveDatabase } from "./config/database.js";
import { validateServerConfig } from "./utils/serverConfig.js";
import { watchOperations } from "./utils/storeSettings.js";
import { startEmailWorker } from "./utils/emailQueue.js";
import { pendingIndexes } from "./utils/indexes.js";
import express from "express";
import mongoose from "mongoose";
import dotenv from "dotenv";
import cors from "cors";
import helmet from "helmet";

// MIDDLEWARE & UTILITIES
import { authenticate } from "./middleware/auth.js";
import { auditTrail } from "./middleware/auditTrail.js";
import { settleWaitingCardOrders } from "./utils/settlement.js";
import { generalLimiter, identifyClient } from "./middleware/rateLimiter.js";
import { errorHandler } from "./middleware/errorHandler.js";
import logger from "./utils/logger.js";

// ROUTES
import userRouter from "./routes/userRouter.js";
import productRouter from "./routes/productRouter.js";
import orderRouter from "./routes/orderRouter.js";
import reviewRouter from "./routes/reviewRouter.js";
import analyticsRouter from "./routes/analyticsRoutes.js";
import contactRouter from "./routes/contactRouter.js";
import categoryRouter from "./routes/categoryRouter.js";
import { couponRouter, settingsRouter, newsletterRouter, logRouter } from "./routes/storeRoutes.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import contentRouter from "./routes/contentRoutes.js";
import { inventoryRouter, purchasingRouter, tillRouter } from "./routes/stockRoutes.js";
import supportRouter from "./routes/supportRoutes.js";
import quoteRouter from "./routes/quoteRoutes.js";
import { sendStockAlerts } from "./controllers/catalogueController.js";
import emailRouter from "./routes/emailRouter.js";

dotenv.config();

const app = express();
if (process.env.TRUST_PROXY_HOPS && /^\d+$/.test(process.env.TRUST_PROXY_HOPS)) app.set("trust proxy", Number(process.env.TRUST_PROXY_HOPS));

// =========================
// SECURITY HEADERS (CAMX-020)
// =========================
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);

// =========================
// CORS CONFIGURATION (CAMX-020)
// =========================
const defaultAllowedOrigins = ["http://localhost:3000", "http://127.0.0.1:3000", "https://camxfrontend.vercel.app", "https://camx.lk", "https://admin.camx.lk", "https://www.camx.lk"];

const envAllowedOrigins = process.env.CORS_ALLOWED_ORIGINS ? process.env.CORS_ALLOWED_ORIGINS.split(",").map((origin) => origin.trim()) : [];

const allowedOrigins = Array.from(new Set([...(process.env.NODE_ENV === "production" ? [] : defaultAllowedOrigins), ...envAllowedOrigins]));

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (e.g. mobile apps, curl, Postman, or server-to-server webhooks like PayHere)
      if (!origin || allowedOrigins.includes(origin) || allowedOrigins.includes("*")) {
        return callback(null, true);
      }
      return callback(Object.assign(new Error("This origin is not allowed."), { statusCode: 403 }));
    },
    credentials: false, // The session cookie only travels through the storefront, never cross-origin.
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Idempotency-Key", "X-Checkout-Session", "X-Request-Id"],
  }),
);

// =========================
// BODY PARSERS & RESOURCE LIMITS (CAMX-007, CAMX-024)
// =========================
app.use(express.urlencoded({ extended: false, limit: "1mb" }));
app.use(express.json({ limit: "1mb" }));

// =========================
// GENERAL RATE LIMITING (CAMX-021)
// =========================
app.use(identifyClient, generalLimiter);

// =========================
// AUTHENTICATION MIDDLEWARE
// =========================
app.get("/health/live", (req, res) => res.json({ success: true }));
app.get("/health/ready", async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ success: false });
    await mongoose.connection.db.admin().ping();
    return res.json({ success: true });
  } catch { return res.status(503).json({ success: false }); }
});
app.use(authenticate);
app.use(auditTrail);


// =========================
// API ROUTES
// =========================

app.use("/api/users", userRouter);
app.use("/api/products", productRouter);
app.use("/api/orders", orderRouter);
app.use("/api/reviews", reviewRouter);
app.use("/api/analytics", analyticsRouter);
app.use("/api/contacts", contactRouter);
app.use("/api/categories", categoryRouter);
app.use("/api/payments", paymentRoutes);
app.use("/api/coupons", couponRouter);
app.use("/api/settings", settingsRouter);
app.use("/api/newsletter", newsletterRouter);
app.use("/api/logs", logRouter);
app.use("/api/emails", emailRouter);
app.use("/api/purchasing", purchasingRouter);
app.use("/api/inventory", inventoryRouter);
app.use("/api/pos", tillRouter);
app.use("/api/support", supportRouter);
app.use("/api/quotes", quoteRouter);
app.use("/api/builder", builderRouter);
app.use("/api/content", contentRouter);

// Health check / root route
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "CAMX.lk Backend Running 🚀",
  });
});

// =========================
// 404 HANDLER
// =========================
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

// =========================
// CENTRALIZED ERROR HANDLER
// =========================
app.use(errorHandler);

// =========================
// SERVER START
// =========================
export async function startServer() {
  const port = validateServerConfig();
  const database = resolveDatabase();
  await mongoose.connect(database.uri, connectionOptions(database));
  logger.info("Connected to MongoDB successfully", { environment: database.name, database: mongoose.connection.name });
  // Checkout relies on unique indexes, so a database that was not migrated must not go unnoticed.
  if (!database.local) pendingIndexes().then((missing) => { if (missing.length) logger.error("Database indexes are missing: run npm run db:migrate", null, { missing: missing.map((item) => `${item.collection} ${JSON.stringify(item.key)}`) }); }).catch((error) => logger.error("Index check failed", error));
  await watchOperations();
  startEmailWorker();
  // Card orders hold stock while the customer pays; free it when they never do.
  setInterval(() => settleWaitingCardOrders().catch((error) => logger.error("Releasing unpaid orders failed", error)), 5 * 60000).unref();
  setInterval(() => sendStockAlerts().catch((error) => logger.error("Stock alerts failed", error)), 60000).unref();
  return app.listen(port, () => logger.info(`Server running on port ${port}`));
}
// Tests import the app without starting it. Anything else starts, and only ever reaches its own environment's database.
if (process.env.NODE_ENV !== "test") startServer().catch(error => {
  logger.error("Server startup failed", error);
  process.exitCode = 1;
  mongoose.disconnect();
});

export default app;
