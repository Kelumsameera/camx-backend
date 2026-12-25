import express from "express";
import { getAllCategories, getCategoryTree, getRootCategories, getCategoryChildren, getCategoryPath, createCategory, updateCategory, deleteCategory } from "../controllers/categoryController.js";
import { allow } from "../middleware/auth.js";

const categoryRouter = express.Router();

// Public Read Routes
categoryRouter.get("/tree", getCategoryTree);
categoryRouter.get("/root", getRootCategories);
categoryRouter.get("/", getAllCategories);
categoryRouter.get("/:id/children", getCategoryChildren);
categoryRouter.get("/:id/path", getCategoryPath);

// Admin Mutation Routes
categoryRouter.post("/", allow("catalogue"), createCategory);
categoryRouter.put("/:id", allow("catalogue"), updateCategory);
categoryRouter.delete("/:id", allow("catalogue"), deleteCategory);

export default categoryRouter;
