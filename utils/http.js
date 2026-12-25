import crypto from "node:crypto";
import mongoose from "mongoose";
import logger from "./logger.js";
import { sanitizeText } from "./xssSanitizer.js";

export const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

export const plain = (value, max = 500) => (typeof value === "string" ? sanitizeText(value).trim().slice(0, max) : "");
export const inTransaction = async (work) => { let result; await mongoose.connection.transaction(async (session) => { result = await work(session); }); return result; };

// Wraps a request handler: known problems become their own answer, anything else is logged and stays private.
export const guard = (work, duplicate = "This was already saved.") => async (req, res) => {
  try { return await work(req, res); }
  catch (error) {
    if (error.code === 11000) return res.status(409).json({ success: false, message: duplicate });
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    if (error.name === "ValidationError") return res.status(400).json({ success: false, message: Object.values(error.errors)[0]?.message || "Check the details." });
    logger.error("Request failed", error, { path: req.originalUrl.split("?")[0] });
    return res.status(500).json({ success: false, message: "Unable to complete this request." });
  }
};

// Short numbers people can read out, such as PO-261225-9F3A1C.
export const newNumber = (prefix) => `${prefix}-${new Date().toISOString().slice(2, 10).replaceAll("-", "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
