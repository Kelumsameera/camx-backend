import express from "express";
import {
  createReview,
  getAllReviews,
  getReviewById,
  voteReview,
  updateReview,
  deleteReview,
  adminGetAllReviews,
  adminUpdateReview,
  adminDeleteReview,
  adminRestoreReview,
  getProductRating,
  getFeaturedReviews,
} from "../controllers/reviewController.js";
import { allow } from "../middleware/auth.js";
import { reviewLimiter } from "../middleware/rateLimiter.js";

const reviewRouter = express.Router();

// =====================================
// PRODUCT REVIEW ROUTES (PUBLIC READ)
// =====================================

reviewRouter.get("/product/:productId", getAllReviews);
reviewRouter.get("/featured", getFeaturedReviews);
reviewRouter.get("/rating/:productId", getProductRating);

// =====================================
// USER REVIEW ROUTES
// =====================================

reviewRouter.post("/", reviewLimiter, createReview);
reviewRouter.patch("/vote/:reviewId", reviewLimiter, voteReview);
reviewRouter.put("/:reviewId", reviewLimiter, updateReview);
reviewRouter.delete("/:reviewId", reviewLimiter, deleteReview);

// =====================================
// ADMIN REVIEW ROUTES
// =====================================

reviewRouter.get("/admin/all", allow("reviews"), adminGetAllReviews);
reviewRouter.put("/admin/:reviewId", allow("reviews"), adminUpdateReview);
reviewRouter.delete("/admin/:reviewId", allow("reviews"), adminDeleteReview);
reviewRouter.patch("/admin/restore/:reviewId", allow("reviews"), adminRestoreReview);

// =====================================
// SINGLE REVIEW ROUTE
// =====================================

reviewRouter.get("/:reviewId", getReviewById);

export default reviewRouter;
