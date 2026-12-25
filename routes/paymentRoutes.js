import express from "express";

const paymentRouter = express.Router();

// Deferred gateway policy: credentials must never implicitly enable these routes.
paymentRouter.use("/payhere", (req, res) => {
  res.status(410).json({ success: false, message: "PayHere payments are disabled." });
});

export default paymentRouter;
