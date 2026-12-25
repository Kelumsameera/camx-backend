import express from "express";
import { bulkAddProducts, createProduct, deleteProduct, getAllProducts, getProductById, updateProduct, getTopSellingProducts, getCategories, getProductFacets, getHomeProducts } from "../controllers/productController.js";
import { allow } from "../middleware/auth.js";

const productRouter = express.Router();

productRouter.get("/", getAllProducts);
productRouter.post("/", allow("catalogue"), createProduct);
productRouter.post("/bulk", allow("catalogue"), bulkAddProducts);
productRouter.get("/top-selling", getTopSellingProducts);
productRouter.get("/categories", getCategories);
productRouter.get("/facets", getProductFacets);
productRouter.get("/home", getHomeProducts);

productRouter.get("/:productId", getProductById);
productRouter.put("/:productId", allow("catalogue"), updateProduct);
productRouter.delete("/:productId", allow("catalogue"), deleteProduct);

export default productRouter;
