import AuditLog from "../models/AuditLog.js";
import InventoryLog from "../models/InventoryLog.js";
import { parsePagination } from "../middleware/validate.js";
import logger from "../utils/logger.js";

const list = (Model, filterOf) => async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req, 50, 100);
    const filter = filterOf(req);
    const [entries, total] = await Promise.all([Model.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit), Model.countDocuments(filter)]);
    return res.json({ entries, page, total, totalPages: Math.ceil(total / limit) });
  } catch (error) { logger.error("Log read failed", error); return res.status(500).json({ message: "Unable to load this log." }); }
};

export const auditLog = list(AuditLog, () => ({}));
export const inventoryLog = list(InventoryLog, (req) => (typeof req.query.productId === "string" ? { productId: req.query.productId } : {}));
