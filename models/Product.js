import mongoose from "mongoose";

const shippingOptionsSchema = new mongoose.Schema(
  {
    priceMatch: { type: Boolean },
    protectionPlan: { type: Boolean },
    protectionFeePercentage: { type: Number, min: 0 },
    freeDelivery: { type: Boolean },
    deliveryDaysMin: { type: Number, min: 0 },
    deliveryDaysMax: { type: Number, min: 0 },
    pickupAvailable: { type: Boolean },
    pickupTime: { type: String },
  },
  { _id: false },
);

const variantSchema = new mongoose.Schema(
  {
    sku: { type: String, required: true, trim: true, maxlength: 60 },
    name: { type: String, required: true, trim: true, maxlength: 100 }, // e.g. "Black / 64GB"
    price: { type: Number, required: true, min: 0 },
    labelPrice: { type: Number, default: 0, min: 0 },
    stock: { type: Number, required: true, min: 0, default: 0 },
    image: { type: String, default: "" },
  },
  { _id: false },
);

const productSchema = new mongoose.Schema(
  {
    productId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    altName: {
      type: [String],
      default: [],
    },
    description: {
      type: String,
      required: true,
    },
    specifications: {
      type: Map,
      of: String,
      default: {},
    },
    price: {
      type: Number,
      required: true,
      min: [0, "Price must be non-negative"],
    },
    labelPrice: {
      type: Number,
      required: true,
      min: [0, "Label price must be non-negative"],
    },
    images: {
      type: [String],
      required: true,
      validate: [(arr) => arr.length > 0, "At least one product image is required."],
    },
    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
      required: true,
      index: true,
    },
    sku: { type: String, trim: true, maxlength: 60, default: "" },
    barcode: { type: String, trim: true, maxlength: 60, default: "" },
    costPrice: { type: Number, min: 0, select: false }, // Admin only
    tags: { type: [String], default: [] },
    isPublished: { type: Boolean, default: true },
    // When present, `stock` is the sum of variant stock and `price` the lowest variant price.
    variants: { type: [variantSchema], default: [], validate: [(list) => new Set(list.map((item) => item.sku)).size === list.length, "Variant SKUs must be unique."] },
    seoTitle: { type: String, trim: true, maxlength: 70, default: "" },
    seoDescription: { type: String, trim: true, maxlength: 170, default: "" },
    isFeatured: { type: Boolean, default: false },
    brand: {
      type: String,
      required: true,
      default: "No Brand",
    },
    stock: {
      type: Number,
      required: true,
      default: 0,
      min: [0, "Stock cannot be negative"],
    },
    isAvailable: {
      type: Boolean,
      default: true,
      index: true,
    },
    shippingOptions: {
      type: shippingOptionsSchema,
      default: undefined,
    },
  },
  {
    timestamps: true,
  },
);

productSchema.index({ category: 1, isAvailable: 1, createdAt: -1 });
productSchema.index({ isAvailable: 1, stock: 1 });
productSchema.index({ isAvailable: 1, price: 1 });
productSchema.index({ isFeatured: 1, createdAt: -1 });
productSchema.index({ sku: 1 }, { unique: true, partialFilterExpression: { sku: { $gt: "" } } });

const Product = mongoose.models.Product || mongoose.model("Product", productSchema);
export default Product;
