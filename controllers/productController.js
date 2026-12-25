import mongoose from "mongoose";
import Product from "../models/Product.js";
import Order from "../models/Order.js";
import Category from "../models/Category.js";
import InventoryLog from "../models/InventoryLog.js";
import Review from "../models/review.js";
import { can } from "../middleware/auth.js";
import { stockByLocation } from "../utils/locations.js";
import { readExtras } from "../utils/productExtras.js";
import { sanitizeHtml, sanitizeText, sanitizeSpecifications } from "../utils/xssSanitizer.js";
import { parsePagination } from "../middleware/validate.js";
import logger from "../utils/logger.js";

const DEFAULT_IMAGE = "https://images.unsplash.com/photo-1519389950473-47ba0277781c?auto=format&fit=crop&w=800&q=80";

async function resolveCategory(categoryId) {
  if (!categoryId || !mongoose.Types.ObjectId.isValid(categoryId)) {
    return null;
  }
  return Category.findById(categoryId);
}

// Catalogue fields shared by create and update. Only fields present in the body are returned.
function readDetails(body) {
  const details = readExtras(body);
  for (const [field, max] of [["sku", 60], ["barcode", 60], ["seoTitle", 70], ["seoDescription", 170]]) if (typeof body[field] === "string") details[field] = sanitizeText(body[field]).slice(0, max);
  for (const field of ["isFeatured", "isPublished"]) if (typeof body[field] === "boolean") details[field] = body[field];
  if (Array.isArray(body.tags)) details.tags = body.tags.filter((tag) => typeof tag === "string").map((tag) => sanitizeText(tag).slice(0, 40)).filter(Boolean).slice(0, 20);
  if (body.costPrice !== undefined && body.costPrice !== null && body.costPrice !== "") details.costPrice = Math.max(0, Number(body.costPrice) || 0);
  if (Array.isArray(body.variants)) {
    details.variants = body.variants.slice(0, 50).map((variant) => ({
      sku: sanitizeText(String(variant?.sku ?? "")), name: sanitizeText(String(variant?.name ?? "")), price: Number(variant?.price), labelPrice: Number(variant?.labelPrice) || 0,
      stock: Math.max(0, Math.trunc(Number(variant?.stock) || 0)), image: typeof variant?.image === "string" ? variant.image : "",
    }));
    if (details.variants.length) {
      if (details.variants.some((variant) => !Number.isFinite(variant.price) || variant.price < 0)) throw Object.assign(new Error("Every option needs a valid price."), { statusCode: 400 });
      const cheapest = details.variants.reduce((low, variant) => (variant.price < low.price ? variant : low));
      details.price = cheapest.price;
      details.labelPrice = cheapest.labelPrice || cheapest.price;
      details.stock = details.variants.reduce((sum, variant) => sum + variant.stock, 0);
      details.isAvailable = details.stock > 0;
    }
  }
  return details;
}

const logStock = (product, change, reason, actorEmail) => (change ? InventoryLog.create({ productId: product.productId, productName: product.name, change, reason, actorEmail }).catch((error) => logger.error("Inventory log failed", error)) : null);

// `stockBefore` is what the form showed when it was opened. A number the editor did not touch keeps its current value.
function keepStock(existing, update, body) {
  const stale = () => { throw Object.assign(new Error("The stock changed while you were editing. Reload the product and try again."), { statusCode: 409 }); };
  const settle = (entered, before, current) => { if (!Number.isSafeInteger(before)) return entered; if (entered === before) return current; if (before !== current) stale(); return entered; };
  if (update.variants?.length) {
    update.variants = update.variants.map((variant) => {
      const old = existing.variants.find((entry) => entry.sku === variant.sku);
      return old ? { ...variant, stock: settle(variant.stock, body.variants.find((entry) => String(entry?.sku ?? "").trim() === variant.sku)?.stockBefore, old.stock) } : variant;
    });
    update.stock = update.variants.reduce((sum, variant) => sum + variant.stock, 0);
  } else update.stock = settle(update.stock, body.stockBefore, existing.stock);
  const preorder = update["preorder.enabled"] ?? existing.preorder?.enabled;
  if ((body.isAvailable === undefined || update.variants?.length) && !preorder) update.isAvailable = update.stock > 0;
  for (const sku of new Set((existing.stockElsewhere || []).filter((entry) => entry.quantity).map((entry) => entry.variantSku || ""))) {
    const total = sku ? update.variants ? update.variants.find((variant) => variant.sku === sku)?.stock ?? 0 : existing.variants.find((variant) => variant.sku === sku)?.stock ?? 0 : update.variants?.length ? 0 : update.stock;
    const { main, ...others } = stockByLocation(existing, sku);
    const away = Object.values(others).reduce((sum, quantity) => sum + quantity, 0);
    if (total < away) throw Object.assign(new Error(`${away} of these are at other locations. Move or adjust them there first.`), { statusCode: 409 });
  }
}

function badInput(res, error) {
  if (error.code === 11000) return res.status(409).json({ success: false, message: "Another product already uses that SKU or product ID." });
  if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
  if (error.name === "ValidationError") return res.status(400).json({ success: false, message: Object.values(error.errors)[0]?.message || "Check the product details." });
  return null;
}

// Format and validate product DTO
async function formatProduct(body, index = 0) {
  const categoryDoc = await resolveCategory(body.category);
  if (!categoryDoc) {
    throw new Error("A valid category is required");
  }

  const categoryCode =
    categoryDoc.name
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 5) || "GEN";

  const randomNumber = Math.floor(1000 + Math.random() * 9000);
  const generatedSKU = `CAM-${categoryCode}-${Date.now()}-${randomNumber}-${index}`;

  const price = Math.max(0, Number(body.price) || 0);
  const labelPrice = Math.max(0, Number(body.labelPrice ?? body.price ?? 0));
  const stockValue = Math.max(0, parseInt(body.stock ?? body.inventory ?? 0, 10) || 0);

  // Specifications sanitization (CAMX-019)
  const specifications = sanitizeSpecifications(body.specifications);

  return {
    productId: body.productId || generatedSKU,
    name: sanitizeText(body.name || "Untitled Product"),
    altName: Array.isArray(body.altName) ? body.altName.map(sanitizeText) : [],
    description: sanitizeHtml(body.description || ""),
    specifications,
    price,
    labelPrice,
    images: Array.isArray(body.images) && body.images.length > 0 ? body.images : [DEFAULT_IMAGE],
    category: categoryDoc._id,
    brand: sanitizeText(body.brand || "CAMX"),
    stock: stockValue,
    isAvailable: body.isAvailable !== undefined ? Boolean(body.isAvailable) : stockValue > 0,
    ...(body.shippingOptions && { shippingOptions: body.shippingOptions }),
    ...readDetails(body),
  };
}

// ==========================================
// CREATE PRODUCT (CAMX-014, CAMX-015)
// ==========================================
export async function createProduct(req, res) {
  try {

    if (!req.body.name || req.body.price === undefined || !req.body.category) {
      return res.status(400).json({ success: false, message: "Product name, price, and category are required." });
    }

    const formattedProduct = await formatProduct(req.body);
    const product = new Product(formattedProduct);
    await product.save();

    await logStock(product, product.stock, "created", req.user.email);
    logger.info("Product created", { productId: product.productId });
    return res.status(201).json({ success: true, message: "Product created successfully", product });
  } catch (error) {
    if (badInput(res, error)) return;
    if (error.message === "A valid category is required") return res.status(400).json({ success: false, message: error.message });
    logger.error("Error creating product", error);
    return res.status(500).json({ success: false, message: "Error creating product" });
  }
}

const VISIBLE = { isAvailable: { $ne: false }, isPublished: { $ne: false } };

// ==========================================
// CATALOGUE READS
// ==========================================
async function withRatings(products) {
  const ratings = await Review.aggregate([
    { $match: { productId: { $in: products.map((product) => product._id) }, hidden: false, deleted: false, status: "approved" } },
    { $group: { _id: "$productId", rating: { $avg: "$rating" }, reviews: { $sum: 1 } } },
  ]);
  const byId = new Map(ratings.map((row) => [String(row._id), row]));
  return products.map((product) => {
    const row = byId.get(String(product._id));
    return { ...product.toObject({ flattenMaps: true }), rating: row ? Math.round(row.rating * 10) / 10 : 0, reviews: row?.reviews || 0 };
  });
}

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const queryText = (value) => (typeof value === "string" ? value.trim().slice(0, 100) : "");

// A category (ID or slug) plus everything nested below it.
async function categoryBranch(value) {
  const all = await Category.find().select("slug parent").lean();
  const root = all.find((category) => String(category._id) === value || category.slug === value);
  if (!root) return [];
  const ids = [root._id];
  for (const id of ids) ids.push(...all.filter((category) => String(category.parent) === String(id) && !ids.some((known) => String(known) === String(category._id))).map((category) => category._id));
  return ids;
}

const SORTS = { newest: { createdAt: -1, _id: -1 }, priceLow: { price: 1, _id: -1 }, priceHigh: { price: -1, _id: -1 }, name: { name: 1, _id: -1 } };

async function catalogueFilter(query, admin) {
  const filter = admin ? {} : { ...VISIBLE };
  const category = queryText(query.category);
  if (category) filter.category = { $in: await categoryBranch(category) };
  // Every word must match somewhere, so "ezviz 3mp" finds "EZVIZ H6C Pro 3MP".
  const words = queryText(query.q).split(/\s+/).filter(Boolean).slice(0, 6);
  if (words.length) filter.$and = words.map((word) => { const pattern = new RegExp(escapeRegex(word), "i"); return { $or: [{ name: pattern }, { altName: pattern }, { brand: pattern }, { sku: pattern }, { barcode: pattern }, { tags: pattern }, { "variants.sku": pattern }] }; });
  const brands = queryText(query.brand).split(",").map((brand) => brand.trim()).filter(Boolean);
  if (brands.length) filter.brand = { $in: brands };
  const price = {};
  if (query.minPrice && Number.isFinite(Number(query.minPrice))) price.$gte = Number(query.minPrice);
  if (query.maxPrice && Number.isFinite(Number(query.maxPrice))) price.$lte = Number(query.maxPrice);
  if (Object.keys(price).length) filter.price = price;
  if (query.inStock === "true") filter.stock = { $gt: 0 };
  if (query.featured === "true") filter.isFeatured = true;
  if (query.onSale === "true") filter.$expr = { $gt: ["$labelPrice", "$price"] };
  const minRating = Number(query.minRating);
  if (minRating >= 1 && minRating <= 5) {
    const rated = await Review.aggregate([{ $match: { hidden: false, deleted: false, status: "approved" } }, { $group: { _id: "$productId", rating: { $avg: "$rating" } } }, { $match: { rating: { $gte: minRating } } }]);
    filter._id = { $in: rated.map((row) => row._id) };
  }
  return filter;
}

export async function getAllProducts(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req, 24, 100);
    const filter = await catalogueFilter(req.query, can(req, "catalogue.read"));
    if (typeof req.query.ids === "string") filter.productId = { $in: req.query.ids.split(",").slice(0, 100) };
    const sort = Object.hasOwn(SORTS, String(req.query.sort)) ? SORTS[req.query.sort] : SORTS.newest;
    const products = await withRatings(await Product.find(filter).select(can(req, "catalogue") ? "+costPrice" : "").populate("category", "name slug").sort(sort).skip(skip).limit(limit));
    if (req.query.paginated === "true") {
      const total = await Product.countDocuments(filter);
      return res.json({ products, page, limit, total, totalPages: Math.ceil(total / limit) });
    }
    return res.status(200).json(products);
  } catch (error) {
    logger.error("Error fetching products", error);
    return res.status(500).json({ success: false, message: "Error fetching products" });
  }
}

// Brands and price range for the catalogue filters.
export async function getProductFacets(req, res) {
  try {
    const visible = VISIBLE;
    const [brands, range] = await Promise.all([
      Product.aggregate([{ $match: visible }, { $group: { _id: "$brand", count: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
      Product.aggregate([{ $match: visible }, { $group: { _id: null, min: { $min: "$price" }, max: { $max: "$price" } } }]),
    ]);
    return res.json({ brands: brands.map((row) => ({ name: row._id, count: row.count })), minPrice: range[0]?.min || 0, maxPrice: range[0]?.max || 0 });
  } catch (error) {
    logger.error("Error fetching facets", error);
    return res.status(500).json({ success: false, message: "Error fetching filters" });
  }
}

async function rankedProducts(match, limit) {
  const rows = await Order.aggregate([{ $match: match }, { $unwind: "$items" }, { $group: { _id: "$items.productId", sold: { $sum: "$items.quantity" } } }, { $sort: { sold: -1, _id: 1 } }, { $limit: limit * 2 }]);
  const products = await Product.find({ productId: { $in: rows.map((row) => row._id) }, ...VISIBLE }).populate("category", "name slug");
  const rank = new Map(rows.map((row, index) => [row._id, index]));
  return products.sort((a, b) => rank.get(a.productId) - rank.get(b.productId)).slice(0, limit);
}

// Everything the homepage shows, in one request, from real products and orders.
export async function getHomeProducts(req, res) {
  try {
    const visible = VISIBLE;
    const find = (filter) => Product.find({ ...visible, ...filter }).populate("category", "name slug").sort(SORTS.newest).limit(8);
    const monthAgo = new Date(Date.now() - 30 * 86400000);
    const lists = await Promise.all([
      find({ isFeatured: true }),
      find({}),
      find({ $expr: { $gt: ["$labelPrice", "$price"] } }),
      rankedProducts({ paymentStatus: "Paid", status: { $ne: "cancelled" } }, 8),
      rankedProducts({ createdAt: { $gte: monthAgo }, status: { $nin: ["cancelled", "refunded"] } }, 8),
    ]);
    const [featured, newArrivals, onSale, bestSellers, trending] = await Promise.all(lists.map(withRatings));
    return res.json({ featured, newArrivals, onSale, bestSellers, trending });
  } catch (error) {
    logger.error("Error fetching home products", error);
    return res.status(500).json({ success: false, message: "Error fetching products" });
  }
}

export async function getProductById(req, res) {
  try {
    const product = await Product.findOne({ productId: req.params.productId }).select(can(req, "catalogue") ? "+costPrice" : "").populate("category", "name slug");
    if (!product || (product.isPublished === false && !can(req, "catalogue.read"))) return res.status(404).json({ success: false, message: "Product not found" });
    return res.status(200).json((await withRatings([product]))[0]);
  } catch (error) {
    logger.error("Error fetching product", error);
    return res.status(500).json({ success: false, message: "Error fetching product" });
  }
}

// ==========================================
// UPDATE PRODUCT (DTO ALLOWLIST) (CAMX-014, CAMX-015)
// ==========================================
export async function updateProduct(req, res) {
  try {

    const existingProduct = await Product.findOne({ productId: req.params.productId }).select("+stockElsewhere");
    if (!existingProduct) return res.status(404).json({ success: false, message: "Product not found" });

    // Explicit DTO Allowlist (CAMX-014)
    const updateDTO = {};

    if (req.body.name !== undefined) updateDTO.name = sanitizeText(req.body.name);
    if (Array.isArray(req.body.altName)) updateDTO.altName = req.body.altName.map(sanitizeText);
    if (req.body.description !== undefined) updateDTO.description = sanitizeHtml(req.body.description);
    if (req.body.brand !== undefined) updateDTO.brand = sanitizeText(req.body.brand);


    if (req.body.price !== undefined) {
      updateDTO.price = Math.max(0, Number(req.body.price) || 0);
    }
    if (req.body.labelPrice !== undefined) {
      updateDTO.labelPrice = Math.max(0, Number(req.body.labelPrice) || 0);
    }

    if (Array.isArray(req.body.images) && req.body.images.length > 0) {
      updateDTO.images = req.body.images;
    }

    if (req.body.inventory !== undefined && req.body.stock === undefined) {
      req.body.stock = req.body.inventory;
    }

    if (req.body.stock !== undefined) {
      const stockNum = Math.max(0, parseInt(req.body.stock, 10) || 0);
      updateDTO.stock = stockNum;
      // Auto sync isAvailable based on stock if not explicitly provided
      if (req.body.isAvailable === undefined) {
        updateDTO.isAvailable = stockNum > 0;
      }
    }

    if (req.body.isAvailable !== undefined) {
      updateDTO.isAvailable = Boolean(req.body.isAvailable);
    }

    if (req.body.specifications && typeof req.body.specifications === "object") {
      updateDTO.specifications = sanitizeSpecifications(req.body.specifications);
    }

    if (req.body.shippingOptions && typeof req.body.shippingOptions === "object") {
      updateDTO.shippingOptions = req.body.shippingOptions;
    }

    if (req.body.category !== undefined) {
      if (!mongoose.Types.ObjectId.isValid(req.body.category)) {
        return res.status(400).json({ success: false, message: "Invalid category id" });
      }
      const categoryExists = await Category.exists({ _id: req.body.category });
      if (!categoryExists) {
        return res.status(404).json({ success: false, message: "Category not found" });
      }
      updateDTO.category = req.body.category;
    }

    Object.assign(updateDTO, readDetails(req.body));
    if (updateDTO.bundleItems?.some((item) => item.productId === existingProduct.productId)) return res.status(400).json({ success: false, message: "A bundle cannot contain itself." });
    if (updateDTO.preorder) {
      if (updateDTO.preorder.enabled) updateDTO.isAvailable = req.body.isAvailable !== false;
      // Set one by one, so places taken by customers in the meantime are kept when the number was not edited.
      for (const [name, value] of Object.entries(updateDTO.preorder)) updateDTO[`preorder.${name}`] = value;
      delete updateDTO.preorder;
    }
    // Stock of a product with options is always the sum of its options.
    if (!updateDTO.variants && existingProduct.variants?.length) for (const field of ["stock", "price", "labelPrice"]) delete updateDTO[field];

    const editsStock = updateDTO.stock !== undefined;
    if (editsStock) keepStock(existingProduct, updateDTO, req.body);
    // Stock is written as a total, so it must still be what it was a moment ago: a sale in between is never undone.
    const unchanged = editsStock ? { stock: existingProduct.stock, ...(existingProduct.variants?.length ? { $and: existingProduct.variants.map(({ sku, stock }) => ({ variants: { $elemMatch: { sku, stock } } })) } : {}) } : {};
    const updatedProduct = await Product.findOneAndUpdate({ productId: req.params.productId, ...unchanged }, { $set: updateDTO }, { returnDocument: "after", runValidators: true }).populate("category", "name slug");
    if (!updatedProduct) return res.status(409).json({ success: false, message: "The stock changed while you were editing. Reload the product and try again." });

    if (updateDTO.stock !== undefined) await logStock(updatedProduct, updateDTO.stock - existingProduct.stock, "adjustment", req.user.email);
    logger.info("Product updated", { productId: req.params.productId });
    return res.status(200).json({ success: true, message: "Product updated successfully", product: updatedProduct });
  } catch (error) {
    if (badInput(res, error)) return;
    logger.error("Error updating product", error);
    return res.status(500).json({ success: false, message: "Error updating product" });
  }
}

// ==========================================
// DELETE PRODUCT
// ==========================================
export async function deleteProduct(req, res) {
  try {

    const deletedProduct = await Product.findOneAndDelete({
      productId: req.params.productId,
    });
    if (!deletedProduct) return res.status(404).json({ success: false, message: "Product not found" });

    logger.info("Product deleted", { productId: req.params.productId });
    return res.status(200).json({ success: true, message: "Product deleted successfully" });
  } catch (error) {
    logger.error("Error deleting product", error);
    return res.status(500).json({ success: false, message: "Error deleting product" });
  }
}

// ==========================================
// BULK ADD PRODUCTS (CAMX-024)
// ==========================================
export async function bulkAddProducts(req, res) {
  try {

    const { products } = req.body;
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ success: false, message: "Products must be a non-empty array" });
    }

    // Resource constraint: max 50 products per bulk request (CAMX-024)
    if (products.length > 50) {
      return res.status(400).json({ success: false, message: "Maximum 50 products allowed per bulk upload" });
    }

    const formattedProducts = await Promise.all(products.map((body, index) => formatProduct(body, index)));
    // All or nothing: one bad row must not leave half a file imported.
    let insertedProducts;
    await mongoose.connection.transaction(async (session) => { insertedProducts = await Product.insertMany(formattedProducts, { session }); });
    for (const product of insertedProducts) await logStock(product, product.stock, "created", req.user.email);

    logger.info("Bulk products added", { count: insertedProducts.length });
    return res.status(201).json({ success: true, message: "Products added successfully", products: insertedProducts });
  } catch (error) {
    if (badInput(res, error)) return;
    if (error.message === "A valid category is required") return res.status(400).json({ success: false, message: "Every product needs a valid category." });
    logger.error("Error adding bulk products", error);
    return res.status(500).json({ success: false, message: "Error adding products" });
  }
}

// ==========================================
// TOP SELLING PRODUCTS
// ==========================================
export async function getTopSellingProducts(req, res) {
  try {
    const topProducts = await Order.aggregate([
      { $match: { paymentStatus: "Paid", status: { $ne: "cancelled" } } },
      { $unwind: "$items" },
      {
        $group: {
          _id: "$items.productId",
          totalSold: { $sum: "$items.quantity" },
        },
      },
      { $sort: { totalSold: -1 } },
      { $limit: 5 },
      {
        $lookup: {
          from: "products",
          localField: "_id",
          foreignField: "productId",
          as: "productDetails",
        },
      },
      { $unwind: "$productDetails" },
      { $unset: "productDetails.costPrice" },
      { $match: { "productDetails.isPublished": { $ne: false } } },
      {
        $lookup: {
          from: "categories",
          localField: "productDetails.category",
          foreignField: "_id",
          as: "productDetails.category",
        },
      },
      { $unwind: { path: "$productDetails.category", preserveNullAndEmptyArrays: true } },
    ]);
    return res.status(200).json(topProducts);
  } catch (error) {
    logger.error("Error fetching top products", error);
    return res.status(500).json({ success: false, message: "Error fetching top products" });
  }
}

// ==========================================
// GET CATEGORIES (Aggregated counts)
// ==========================================
export async function getCategories(req, res) {
  try {
    const categories = await Product.aggregate([
      { $group: { _id: "$category", count: { $sum: 1 } } },
      {
        $lookup: {
          from: "categories",
          localField: "_id",
          foreignField: "_id",
          as: "category",
        },
      },
      { $unwind: { path: "$category", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0,
          categoryId: "$category._id",
          name: { $ifNull: ["$category.name", "Uncategorized"] },
          count: 1,
        },
      },
      { $sort: { count: -1 } },
    ]);
    return res.status(200).json(categories);
  } catch (error) {
    logger.error("Error fetching categories", error);
    return res.status(500).json({ success: false, message: "Error fetching categories" });
  }
}
