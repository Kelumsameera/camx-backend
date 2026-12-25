// Shared setup. Importing this file prepares an isolated database named after the test file.
import path from "node:path";
import crypto from "node:crypto";
import request from "supertest";
import mongoose from "mongoose";
import { connectionOptions, resolveDatabase } from "../config/database.js";

const base = resolveDatabase(process.env, "test");
const file = path.basename(process.argv[1] || "suite").replace(/\.test\.js$/, "").replace(/[^a-z0-9]/gi, "").toLowerCase();
const uri = base.uri.replace(/\/([^/?]+)(\?|$)/, `/$1_${file}$2`);

Object.assign(process.env, {
  NODE_ENV: "test", APP_ENV: "test", SECRET_KEY: "integration-test-secret-key-1234567890", EMAIL: "", GMAIL_APP_PASSWORD: "", SMTP_HOST: "",
  ADMIN_ALERT_EMAIL: "alerts@test.lk", REQUIRE_EMAIL_VERIFICATION: "false", ADMIN_MFA_REQUIRED: "false", MAIL_DISABLED: "false",
  SHIPPING_FLAT_RATE: "", SHIPPING_DISTRICT_RATES: "", SHIPPING_FREE_THRESHOLD: "", GOOGLE_CLIENT_ID: "camx-client",
  BANK_NAME: "Test Bank", BANK_ACCOUNT_NAME: "CAMX", BANK_ACCOUNT_NUMBER: "12345678", BANK_BRANCH: "Colombo",
  PAYHERE_ENABLED: "true", PAYHERE_MERCHANT_ID: "M1", PAYHERE_MERCHANT_SECRET: "S1", PAYHERE_SANDBOX: "true", PAYHERE_APP_ID: "", PAYHERE_APP_SECRET: "",
  PAYHERE_NOTIFY_URL: "https://api.test/notify", STORE_URL: "https://store.test", STOREFRONT_KEY: "",
});

export const { default: app } = await import("../index.js");
await import("../models/index.js");
export const models = mongoose.models;
export const PASSWORD = "Password-123";

export async function openDatabase() {
  await mongoose.connect(uri, connectionOptions({ local: true }));
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(models).map((model) => model.syncIndexes()));
}
export async function closeDatabase() { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }

// What a browser keeps after a response: the cookies, and the value it echoes in the CSRF header.
export function sessionOf(response, previous = {}) {
  const jar = { ...previous.jar };
  for (const line of response.headers["set-cookie"] || []) { const [pair] = line.split(";"); const at = pair.indexOf("="); if (pair.slice(at + 1)) jar[pair.slice(0, at)] = pair.slice(at + 1); else delete jar[pair.slice(0, at)]; }
  return { jar, cookie: Object.entries(jar).map(([name, value]) => `${name}=${value}`).join("; "), csrf: jar["XSRF-TOKEN"] || "" };
}
export function as(method, url, session) {
  const call = request(app)[method](url);
  return session ? call.set("Cookie", session.cookie).set("X-XSRF-TOKEN", session.csrf) : call;
}
export async function register(email, role) {
  const response = await as("post", "/api/users").send({ email, firstName: "A", lastName: "B", password: PASSWORD, role: "admin" });
  if (response.status !== 201) throw new Error(`Registration failed: ${JSON.stringify(response.body)}`);
  if (!role) return sessionOf(response);
  await models.User.updateOne({ email }, { role, isEmailVerified: true });
  return signIn(email);
}
export const signIn = async (email, password = PASSWORD) => sessionOf(await as("post", "/api/users/login").send({ email, password }));

export const details = { name: "Test Buyer", email: "guest@test.lk", phone: "0771234567", address: "1 Main St", city: "Colombo", district: "Colombo" };
let counter = 0;
let category;
export async function makeProduct(data = {}) {
  category ||= await models.Category.findOne() || await models.Category.create({ name: "Cameras", slug: "cameras" });
  counter += 1;
  return models.Product.create({ productId: `P-${counter}`, name: `Camera ${counter}`, description: "d", price: 1000, labelPrice: 1200, images: ["/a.jpg"], category: category._id, brand: "EZVIZ", stock: 10, ...data });
}
export const checkout = (items, extra = {}, session) => as("post", "/api/orders/checkout", session).set("Idempotency-Key", extra.key || crypto.randomUUID()).set("X-Checkout-Session", extra.session || crypto.randomUUID()).send({ ...details, items, paymentMethod: "COD", ...extra, key: undefined, session: undefined });
export const stockOf = async (product) => (await models.Product.findOne({ productId: product.productId })).stock;
