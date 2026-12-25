// Fills the local development database with invented sample data. It refuses every other environment.
import bcrypt from "bcrypt";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { connectionOptions, resolveDatabase } from "../config/database.js";
import "../models/index.js";

dotenv.config({ quiet: true });
try {
  if ((process.env.APP_ENV || "development") !== "development" || process.env.NODE_ENV === "production") throw new Error("Seeding is for the development environment only.");
  const target = resolveDatabase(process.env, "development");
  await mongoose.connect(target.uri, connectionOptions(target));
  const { User, Category, Product, Setting } = mongoose.models;
  if (process.argv.includes("--reset")) await mongoose.connection.dropDatabase();
  else if (await Product.exists({})) throw new Error("The development database already has products. Add --reset to replace everything in it.");
  await Promise.all(Object.values(mongoose.models).map((model) => model.syncIndexes()));

  const password = await bcrypt.hash(process.env.DEV_SEED_PASSWORD || "Local-Dev-Only-1", 10);
  const user = (email, firstName, role) => ({ email, firstName, lastName: "Sample", role, password, isEmailVerified: true });
  await User.create([user("admin@camx.test", "Admin", "admin"), user("manager@camx.test", "Manager", "manager"), user("cashier@camx.test", "Cashier", "cashier"), user("support@camx.test", "Support", "support"), user("buyer@camx.test", "Buyer", "customer"), user("shopper@camx.test", "Shopper", "customer")]);

  const [cameras, accessories] = await Category.create([{ name: "Sample Cameras", slug: "sample-cameras" }, { name: "Sample Accessories", slug: "sample-accessories" }]);
  const image = (text) => `https://placehold.co/800x800/png?text=${encodeURIComponent(text)}`;
  const product = (number, category, price, stock, extra = {}) => ({ productId: `SAMPLE-${number}`, sku: `SMP-${number}`, barcode: `20000000${String(number).padStart(4, "0")}`, name: `Sample product ${number}`, description: "Invented item for local development. It does not describe a real product.", price, labelPrice: price, stock, images: [image(`Sample ${number}`)], category: category._id, brand: number % 2 ? "Sample Brand A" : "Sample Brand B", ...extra });
  await Product.create([
    ...Array.from({ length: 10 }, (_, index) => product(index + 1, cameras, 5000 + index * 1500, index === 3 ? 0 : 12, { isFeatured: index < 4, labelPrice: 5500 + index * 1700 })),
    product(11, cameras, 9000, 10, { variants: [{ sku: "SMP-11-WH", name: "White", price: 9000, stock: 6 }, { sku: "SMP-11-BK", name: "Black", price: 9500, stock: 4 }] }),
    product(12, accessories, 750, 40), product(13, accessories, 1200, 3),
  ]);
  await Setting.create({ key: "store", announcement: "Sample store: local development data", shipping: { flatRate: 400, freeThreshold: 25000 } });
  console.log(`Seeded ${target.database}. Sign in with admin@camx.test or buyer@camx.test and DEV_SEED_PASSWORD.`);
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { await mongoose.disconnect(); }
