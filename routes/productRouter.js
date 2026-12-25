import express from "express";
import { bulkAddProducts, createProduct, deleteProduct, getAllProducts, getProductById, updateProduct, getTopSellingProducts, getCategories, getProductFacets, getHomeProducts } from "../controllers/productController.js";
import * as extras from "../controllers/catalogueController.js";
import { allow } from "../middleware/auth.js";
import { contactLimiter } from "../middleware/rateLimiter.js";
import { validateObjectId } from "../middleware/validate.js";

const productRouter = express.Router();

productRouter.get("/", getAllProducts);
productRouter.post("/", allow("catalogue"), createProduct);
productRouter.post("/bulk", allow("catalogue"), bulkAddProducts);
productRouter.get("/top-selling", getTopSellingProducts);
productRouter.get("/categories", getCategories);
productRouter.get("/facets", getProductFacets);
productRouter.get("/home", getHomeProducts);

productRouter.route("/spec-templates").get(allow("catalogue"), extras.listTemplates).post(allow("catalogue"), extras.createTemplate);
productRouter.route("/spec-templates/:id").all(allow("catalogue"), validateObjectId("id")).put(extras.updateTemplate).delete(extras.deleteTemplate);
productRouter.get("/:productId/related", extras.relatedProducts);
productRouter.post("/:productId/alert", contactLimiter, extras.addStockAlert);
productRouter.post("/:productId/assemble", allow("inventory"), extras.assembleBundle);
productRouter.get("/:productId", getProductById);
productRouter.put("/:productId", allow("catalogue"), updateProduct);
productRouter.delete("/:productId", allow("catalogue"), deleteProduct);

export default productRouter;
