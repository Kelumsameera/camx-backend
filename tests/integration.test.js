import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import request from "supertest";
import mongoose from "mongoose";
import axios from "axios";

// Needs a disposable local replica set, e.g. TEST_MONGO_URI="mongodb://127.0.0.1:27099/camx_test?replicaSet=camxtest"
const uri = process.env.TEST_MONGO_URI;
// A silent skip on CI would look like a pass.
if (!uri && process.env.CI) throw new Error("TEST_MONGO_URI is required on CI.");
if (uri && !/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) throw new Error("Integration tests only run against a local database.");

Object.assign(process.env, {
  NODE_ENV: "test", SECRET_KEY: "integration-test-secret-key-1234567890", EMAIL: "", GMAIL_APP_PASSWORD: "",
  SHIPPING_FLAT_RATE: "", SHIPPING_DISTRICT_RATES: "", SHIPPING_FREE_THRESHOLD: "", GOOGLE_CLIENT_ID: "camx-client",
  BANK_NAME: "Test Bank", BANK_ACCOUNT_NAME: "CAMX", BANK_ACCOUNT_NUMBER: "12345678", BANK_BRANCH: "Colombo",
  PAYHERE_ENABLED: "true", PAYHERE_MERCHANT_ID: "M1", PAYHERE_MERCHANT_SECRET: "S1", PAYHERE_SANDBOX: "true",
  PAYHERE_NOTIFY_URL: "https://api.test/notify", STORE_URL: "https://store.test",
});

const { default: app } = await import("../index.js");
const { default: User } = await import("../models/User.js");
const { default: Product } = await import("../models/Product.js");
const { default: Order } = await import("../models/Order.js");
const { default: Coupon } = await import("../models/Coupon.js");
const { default: Category } = await import("../models/Category.js");
const { default: InventoryLog } = await import("../models/InventoryLog.js");
const { default: AuditLog } = await import("../models/AuditLog.js");
const { releaseExpiredCardOrders } = await import("../utils/orderTransactions.js");
const { default: Otp } = await import("../models/otp.js");

const PASSWORD = "Password-123";
const today = new Date().toISOString().slice(0, 10);
let category;
let admin;
let customer;
let other;

const as = (method, path, token) => { const call = request(app)[method](path); return token ? call.set("Authorization", `Bearer ${token}`) : call; };
const details = { name: "Test Buyer", email: "guest@test.lk", phone: "0771234567", address: "1 Main St", city: "Colombo", district: "Colombo" };
let counter = 0;
const makeProduct = (data = {}) => { counter += 1; return Product.create({ productId: `P-${counter}`, name: `Camera ${counter}`, description: "d", price: 1000, labelPrice: 1200, images: ["/a.jpg"], category: category._id, brand: "EZVIZ", stock: 10, ...data }); };
const checkout = (items, extra = {}, token) => as("post", "/api/orders/checkout", token).set("Idempotency-Key", extra.key || crypto.randomUUID()).set("X-Checkout-Session", extra.session || crypto.randomUUID()).send({ ...details, items, paymentMethod: "COD", ...extra, key: undefined, session: undefined });
const stockOf = async (product) => (await Product.findOne({ productId: product.productId })).stock;
const setStatus = (orderId, status, extra = {}) => as("put", `/api/orders/${orderId}`, admin).send({ status, ...extra });
async function register(email) {
  assert.equal((await as("post", "/api/users").send({ email, firstName: "A", lastName: "B", password: PASSWORD, role: "admin" })).status, 201);
  return (await as("post", "/api/users/login").send({ email, password: PASSWORD })).body.token;
}

describe("CAMX API", { skip: uri ? false : "TEST_MONGO_URI is not set" }, () => {
  before(async () => {
    await mongoose.connect(uri);
    await mongoose.connection.dropDatabase();
    await Promise.all(Object.values(mongoose.models).map((model) => model.syncIndexes()));
    category = await Category.create({ name: "Cameras", slug: "cameras" });
    customer = await register("customer@test.lk");
    other = await register("other@test.lk");
    await register("admin@test.lk");
    await User.updateOne({ email: "admin@test.lk" }, { role: "admin" });
    admin = (await as("post", "/api/users/login").send({ email: "admin@test.lk", password: PASSWORD })).body.token;
  });
  after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

  test("registration ignores a client-supplied role and rejects weak passwords", async () => {
    assert.equal((await User.findOne({ email: "customer@test.lk" })).role, "customer");
    assert.equal((await as("post", "/api/users").send({ email: "x@test.lk", firstName: "A", lastName: "B", password: "short" })).status, 400);
    assert.equal((await as("post", "/api/users").send({ email: "customer@test.lk", firstName: "A", lastName: "B", password: PASSWORD })).status, 400);
  });

  test("login does not reveal which emails exist and rejects query objects", async () => {
    const wrong = await as("post", "/api/users/login").send({ email: "customer@test.lk", password: "nope" });
    const missing = await as("post", "/api/users/login").send({ email: "nobody@test.lk", password: "nope" });
    assert.equal(wrong.status, 401);
    assert.deepEqual([wrong.status, wrong.body], [missing.status, missing.body]);
    assert.equal((await as("post", "/api/users/login").send({ email: { $gt: "" }, password: { $gt: "" } })).status, 400);
    assert.equal((await as("get", "/api/users/profile", "not-a-token")).status, 401);
  });

  test("Google login checks the audience and closes a pre-registered password account", async (t) => {
    let aud = "another-site";
    t.mock.method(axios, "get", async (url) => ({ data: url.includes("tokeninfo") ? { aud } : { email: "victim@test.lk", email_verified: true, given_name: "V", family_name: "I" } }));
    const squatter = await register("victim@test.lk");
    assert.equal((await as("post", "/api/users/google-login").send({ token: "t" })).status, 401);
    aud = "camx-client";
    const login = await as("post", "/api/users/google-login").send({ token: "t" });
    assert.equal(login.status, 200);
    assert.equal(await User.countDocuments({ email: "victim@test.lk" }), 1);
    assert.equal((await as("get", "/api/users/profile", squatter)).status, 401);
    assert.equal((await as("post", "/api/users/login").send({ email: "victim@test.lk", password: PASSWORD })).status, 401);
    assert.equal((await as("post", "/api/users/google-login").send({ token: "t" })).status, 200);
    assert.equal((await as("get", "/api/users/profile", login.body.token)).status, 200);
  });

  test("email verification and password reset codes are single use", async () => {
    const token = await register("codes@test.lk");
    const hash = (key, code) => crypto.createHmac("sha256", process.env.SECRET_KEY).update(`${key}:${code}`).digest("hex");
    await Otp.create({ email: "verify:codes@test.lk", otp: hash("verify:codes@test.lk", "123456") });
    assert.equal((await as("post", "/api/users/verify-email", token).send({ code: "000000" })).status, 400);
    assert.equal((await as("post", "/api/users/verify-email", token).send({ code: "123456" })).status, 200);
    await Otp.create({ email: "codes@test.lk", otp: hash("codes@test.lk", "654321") });
    const reset = { email: "codes@test.lk", otp: "654321", newPassword: "Another-Pass-1" };
    assert.equal((await as("post", "/api/users/reset-password").send(reset)).status, 200);
    assert.equal((await as("post", "/api/users/reset-password").send(reset)).status, 400);
    assert.equal((await as("get", "/api/users/profile", token)).status, 401);
  });

  test("admin endpoints reject guests and customers", async () => {
    for (const [method, path] of [["get", "/api/users/all"], ["get", "/api/coupons"], ["post", "/api/coupons"], ["put", "/api/settings"], ["get", "/api/newsletter"], ["get", "/api/logs/audit"], ["get", "/api/logs/inventory"], ["post", "/api/products"], ["put", "/api/products/P-1"], ["delete", "/api/products/P-1"], ["post", "/api/categories"], ["get", "/api/orders/analytics/comprehensive"], ["get", "/api/orders/download"], ["put", "/api/orders/x"], ["post", "/api/orders/pos/checkout"], ["get", "/api/reviews/admin/all"], ["get", "/api/contacts/admin/all"]]) {
      assert.equal((await as(method, path)).status, 401, `guest ${method} ${path}`);
      assert.equal((await as(method, path, customer)).status, 403, `customer ${method} ${path}`);
    }
  });

  test("checkout prices come from the database and retries never duplicate an order", async () => {
    const product = await makeProduct();
    const key = crypto.randomUUID();
    const session = crypto.randomUUID();
    const items = [{ productId: product.productId, quantity: 2, unitPrice: 1, price: 1 }];
    const first = await checkout(items, { key, session, total: 2 });
    const second = await checkout(items, { key, session, total: 2 });
    assert.equal(first.status, 201);
    assert.equal(first.body.order.total, 2000);
    assert.equal(second.status, 200);
    assert.equal(second.body.order.orderId, first.body.order.orderId);
    assert.equal(await stockOf(product), 8);
    assert.equal(first.body.order.requestFingerprint, undefined);
    assert.equal((await checkout(items, { discountPercent: 50 })).status, 400);
    assert.equal((await checkout(items, { expectedTotal: 1 })).status, 409);
    assert.equal((await checkout(items, { phone: "" })).status, 400);
    assert.equal((await checkout([{ productId: product.productId, quantity: -1 }])).status, 400);
  });

  test("concurrent buyers cannot oversell the last items", async () => {
    const product = await makeProduct({ stock: 3 });
    const results = await Promise.all(Array.from({ length: 8 }, () => checkout([{ productId: product.productId, quantity: 1 }])));
    assert.equal(results.filter((result) => result.status === 201).length, 3);
    assert.equal(await stockOf(product), 0);
  });

  test("options have their own price and stock", async () => {
    const product = await makeProduct();
    const saved = await as("put", `/api/products/${product.productId}`, admin).send({ variants: [{ sku: "BLK", name: "Black", price: 1500, stock: 2 }, { sku: "WHT", name: "White", price: 1300, stock: 5 }] });
    assert.deepEqual([saved.status, saved.body.product.price, saved.body.product.stock], [200, 1300, 7]);
    assert.equal((await checkout([{ productId: product.productId, quantity: 1 }])).status, 400);
    assert.equal((await checkout([{ productId: product.productId, variantSku: "BLK", quantity: 3 }])).status, 400);
    const order = await checkout([{ productId: product.productId, variantSku: "BLK", quantity: 2 }], {}, customer);
    assert.deepEqual([order.status, order.body.order.total, order.body.order.items[0].variantName], [201, 3000, "Black"]);
    let live = await Product.findOne({ productId: product.productId });
    assert.deepEqual([live.stock, live.variants[0].stock, live.variants[1].stock], [5, 0, 5]);
    assert.equal((await as("post", `/api/orders/${order.body.order.orderId}/cancel`, customer)).status, 200);
    live = await Product.findOne({ productId: product.productId });
    assert.deepEqual([live.stock, live.variants[0].stock], [7, 2]);
    assert.equal(await InventoryLog.countDocuments({ productId: product.productId, orderId: order.body.order.orderId }), 2);
  });

  test("coupons are validated, capped, limited and released on cancellation", async () => {
    const product = await makeProduct({ price: 10000, stock: 50 });
    const items = [{ productId: product.productId, quantity: 1 }];
    assert.equal((await as("post", "/api/coupons", admin).send({ code: "bad", type: "percent", value: 150 })).status, 400);
    assert.equal((await as("post", "/api/coupons", admin).send({ code: "save20", type: "percent", value: 20, maxDiscount: 1500, minSubtotal: 5000, usageLimit: 1 })).status, 201);
    const quote = await as("post", "/api/orders/quote").send({ items, district: "Colombo", couponCode: "SAVE20" });
    assert.deepEqual([quote.body.discountGiven, quote.body.total], [1500, 8500]);
    const bad = await as("post", "/api/orders/quote").send({ items, district: "Colombo", couponCode: "NOPE99" });
    assert.ok(bad.body.couponError);
    assert.equal(bad.body.total, 10000);
    const raced = await Promise.all([checkout(items, { couponCode: "save20" }, customer), checkout(items, { couponCode: "save20" }, other)]);
    assert.deepEqual(raced.map((result) => result.status).sort(), [201, 400]);
    const winner = raced.find((result) => result.status === 201).body.order;
    assert.equal(winner.total, 8500);
    assert.equal((await setStatus(winner.orderId, "cancelled")).status, 200);
    assert.equal((await Coupon.findOne({ code: "SAVE20" })).usedCount, 0);
    await Coupon.create({ code: "OLD10", type: "fixed", value: 10, expiresAt: new Date(Date.now() - 1000) });
    assert.equal((await checkout(items, { couponCode: "OLD10" })).status, 400);
    await Coupon.create({ code: "ONCE", type: "fixed", value: 99999, onePerCustomer: true });
    assert.equal((await checkout(items, { couponCode: "ONCE" }, customer)).body.order.total, 0);
    assert.equal((await checkout(items, { couponCode: "ONCE" }, customer)).status, 400);
  });

  test("order lifecycle: only valid steps, then return and refund with restock", async () => {
    const product = await makeProduct();
    const { orderId } = (await checkout([{ productId: product.productId, quantity: 1 }], {}, customer)).body.order;
    assert.equal((await setStatus(orderId, "delivered")).status, 409);
    assert.equal((await setStatus(orderId, "paid")).status, 400);
    for (const status of ["confirmed", "processing", "packed"]) assert.equal((await setStatus(orderId, status)).status, 200, status);
    assert.equal((await as("post", `/api/orders/${orderId}/cancel`, customer)).status, 409);
    assert.equal((await setStatus(orderId, "shipped", { courier: "Koombiyo", trackingNumber: "TRK1" })).status, 200);
    assert.equal((await setStatus(orderId, "cancelled")).status, 409);
    assert.equal((await setStatus(orderId, "delivered")).status, 200);
    assert.equal((await setStatus(orderId, "refunded", { note: "early" })).status, 409, "unpaid orders cannot be refunded");
    assert.equal((await as("patch", `/api/orders/${orderId}/payment/collect`, admin).send({ verifiedAmount: 1000, reason: "cash" })).status, 200);
    assert.equal((await as("post", `/api/orders/${orderId}/return`, other).send({ reason: "not mine" })).status, 404);
    assert.equal((await as("post", `/api/orders/${orderId}/return`, customer).send({ reason: "wrong item" })).status, 200);
    assert.equal((await setStatus(orderId, "returned", { restock: true })).status, 200);
    assert.equal((await setStatus(orderId, "refunded", { note: "bank refund", restock: true })).status, 200);
    assert.equal(await stockOf(product), 10, "restocked exactly once");
    const view = (await as("get", `/api/orders/${orderId}`, customer)).body;
    assert.equal(view.trackingNumber, "TRK1");
    assert.ok(view.statusHistory.every((entry) => entry.actorEmail === undefined));
    assert.equal(view.paymentAudit, undefined);
  });

  test("orders are private; guests track with ID and email", async () => {
    const product = await makeProduct();
    const { orderId } = (await checkout([{ productId: product.productId, quantity: 1 }], {}, customer)).body.order;
    assert.equal((await as("get", `/api/orders/${orderId}`)).status, 403);
    assert.equal((await as("get", `/api/orders/${orderId}`, other)).status, 403);
    assert.equal((await as("post", `/api/orders/${orderId}/cancel`, other)).status, 404);
    assert.equal((await as("post", "/api/orders/track").send({ orderId, email: "wrong@test.lk" })).status, 404);
    const tracked = await as("post", "/api/orders/track").send({ orderId, email: "GUEST@test.lk" });
    assert.equal(tracked.status, 200);
    assert.equal(tracked.body.order.address, undefined);
  });

  test("bank transfers must be verified before fulfilment", async () => {
    const product = await makeProduct();
    const paid = { paymentMethod: "BANK_TRANSFER", paymentDetails: { transferReference: "REF-1", transferDate: today, transferredAmount: 1000 } };
    const { orderId } = (await checkout([{ productId: product.productId, quantity: 1 }], paid)).body.order;
    assert.equal((await setStatus(orderId, "confirmed")).status, 409);
    assert.equal((await as("patch", `/api/orders/${orderId}/bank-transfer/verify`, admin).send({ decision: "Approved", reason: "on statement", verifiedAmount: 1000 })).status, 200);
    assert.equal((await setStatus(orderId, "confirmed")).status, 200);
    assert.equal((await checkout([{ productId: product.productId, quantity: 1 }], paid)).status, 409);
  });

  test("PayHere: only a correctly signed callback for the exact amount marks an order paid", async () => {
    const product = await makeProduct({ stock: 5 });
    const md5 = (value) => crypto.createHash("md5").update(value).digest("hex").toUpperCase();
    const callback = (orderId, amount, code, id = "pay1", secret = "S1") => as("post", "/api/payments/payhere/notify").type("form").send({ merchant_id: "M1", order_id: orderId, payment_id: id, payhere_amount: amount, payhere_currency: "LKR", status_code: code, method: "TEST", md5sig: md5(`M1${orderId}${amount}LKR${code}${md5(secret)}`) });
    const card = async () => (await checkout([{ productId: product.productId, quantity: 1 }], { paymentMethod: "CARD" })).body.order.orderId;
    const orderId = await card();
    const start = await as("post", "/api/payments/payhere/start").send({ orderId, email: details.email });
    assert.equal(start.body.fields.hash, md5(`M1${orderId}1000.00LKR${md5("S1")}`));
    assert.match(start.body.action, /sandbox/);
    assert.equal((await setStatus(orderId, "confirmed")).status, 409);
    assert.equal((await callback(orderId, "1000.00", "2", "p", "wrong")).status, 400);
    assert.equal((await callback(orderId, "1.00", "2")).status, 400);
    assert.equal((await Order.findOne({ orderId })).paymentStatus, "Pending");
    assert.equal((await callback(orderId, "1000.00", "2")).status, 200);
    assert.equal((await callback(orderId, "1000.00", "2")).status, 200);
    const paid = await Order.findOne({ orderId });
    assert.deepEqual([paid.paymentStatus, paid.status, paid.statusHistory.length, paid.paymentAudit.length], ["Paid", "paid", 2, 0]);
    assert.equal((await callback(orderId, "1000.00", "-2")).status, 200);
    assert.equal((await Order.findOne({ orderId })).paymentStatus, "Paid", "a late failure cannot undo a payment");
    const failed = await card();
    assert.equal(await stockOf(product), 3);
    await callback(failed, "1000.00", "-2");
    await callback(failed, "1000.00", "-2");
    assert.equal(await stockOf(product), 4);
    await callback(failed, "1000.00", "2", "late");
    const late = await Order.findOne({ orderId: failed });
    assert.deepEqual([late.status, late.paymentAudit.length], ["cancelled", 1]);
    const stale = await card();
    await Order.collection.updateOne({ orderId: stale }, { $set: { createdAt: new Date(Date.now() - 7200000) } });
    await releaseExpiredCardOrders(60);
    assert.equal((await Order.findOne({ orderId: stale })).status, "cancelled");
    assert.equal(await stockOf(product), 4);
  });

  test("catalogue: search, filters, drafts and hidden cost price", async () => {
    const child = await Category.create({ name: "Indoor", slug: "indoor", parent: category._id, level: 1 });
    const cam = await makeProduct({ name: "Zeta H6C (Pro) 3MP", brand: "Zeta", category: child._id, price: 7000, labelPrice: 9000, costPrice: 4000, tags: ["wifi"] });
    const draft = await makeProduct({ name: "Zeta Draft", brand: "Zeta", isPublished: false });
    const search = async (query) => (await as("get", `/api/products?paginated=true&${query}`)).body.products.map((product) => product.productId);
    assert.deepEqual(await search("q=3mp%20zeta"), [cam.productId]);
    assert.deepEqual(await search("q=(pro)"), [cam.productId]);
    assert.deepEqual(await search("q=wifi"), [cam.productId]);
    assert.ok((await search("category=cameras")).includes(cam.productId));
    assert.deepEqual(await search("category=indoor&onSale=true&minPrice=6000&maxPrice=8000"), [cam.productId]);
    assert.deepEqual(await search("category=missing"), []);
    assert.equal((await as("get", `/api/products/${draft.productId}`)).status, 404);
    assert.equal((await checkout([{ productId: draft.productId, quantity: 1 }])).status, 400);
    assert.equal((await as("get", `/api/products/${cam.productId}`)).body.costPrice, undefined);
    assert.equal((await as("get", `/api/products/${cam.productId}`, admin)).body.costPrice, 4000);
    const review = await as("post", "/api/reviews", customer).send({ productId: String(cam._id), name: "Test Buyer", rating: 4, title: "Good", comment: "Works well", verified: true });
    assert.deepEqual([review.status, review.body.review.verified], [201, false]);
    assert.deepEqual((({ rating, reviews }) => [rating, reviews])((await as("get", `/api/products/${cam.productId}`)).body), [4, 1]);
    assert.deepEqual(await search("minRating=4"), [cam.productId]);
    assert.deepEqual(await search("minRating=5"), []);
    const home = await as("get", "/api/products/home");
    assert.equal(home.status, 200);
    assert.ok(!JSON.stringify(home.body).includes("costPrice"));
  });

  test("account: addresses, bag merge, password change and deletion", async () => {
    const token = await register("account@test.lk");
    const address = { name: "A", phone: "0771234567", address: "1 St", city: "Kandy", district: "Kandy" };
    const first = await as("post", "/api/users/addresses", token).send(address);
    assert.equal(first.body[0].isDefault, true);
    assert.equal((await as("post", "/api/users/addresses", token).send({ ...address, isDefault: true })).body.filter((item) => item.isDefault).length, 1);
    assert.equal((await as("delete", `/api/users/addresses/${first.body[0]._id}`, other)).status, 404);
    const [a, b] = [await makeProduct(), await makeProduct()];
    await as("put", "/api/users/bag", token).send({ cart: [{ productId: a.productId, quantity: 3 }], wishlist: [a.productId] });
    const merge = { cart: [{ productId: a.productId, quantity: 1 }, { productId: b.productId, quantity: 1 }], wishlist: [b.productId], merge: true };
    await as("put", "/api/users/bag", token).send(merge);
    const bag = (await as("put", "/api/users/bag", token).send(merge)).body;
    assert.deepEqual(bag.cart.map((item) => item.quantity), [3, 1]);
    assert.equal(bag.wishlist.length, 2);
    assert.equal((await as("put", "/api/users/password", token).send({ currentPassword: "wrong", newPassword: "New-Password-1" })).status, 400);
    const changed = await as("put", "/api/users/password", token).send({ currentPassword: PASSWORD, newPassword: "New-Password-1" });
    assert.equal(changed.status, 200);
    assert.equal((await as("get", "/api/users/profile", token)).status, 401, "old sessions end");
    assert.equal((await as("post", "/api/users/delete-account", changed.body.token).send({ confirmEmail: "nope" })).status, 400);
    assert.equal((await as("post", "/api/users/delete-account", changed.body.token).send({ confirmEmail: "account@test.lk" })).status, 200);
    assert.equal((await as("get", "/api/users/profile", changed.body.token)).status, 401);
  });

  test("settings: validation, public read, delivery rates and audit trail", async () => {
    assert.equal((await as("put", "/api/settings", admin).send({ promoLink: "javascript:alert(1)" })).status, 400);
    assert.equal((await as("put", "/api/settings", admin).send({ promoLink: "//evil.test" })).status, 400);
    assert.equal((await as("put", "/api/settings", admin).send({ announcement: "<b>Hi</b>", shipping: { flatRate: 400, freeThreshold: 5000, districtRates: { Jaffna: 700 } } })).status, 200);
    assert.equal((await as("get", "/api/settings")).body.announcement, "Hi");
    const product = await makeProduct({ price: 1000 });
    const quote = async (district, quantity) => (await as("post", "/api/orders/quote").send({ items: [{ productId: product.productId, quantity }], district })).body.shipping;
    assert.deepEqual([await quote("Colombo", 1), await quote("Jaffna", 1), await quote("Jaffna", 5)], [400, 700, 0]);
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    const entry = await AuditLog.findOne({ path: "/api/settings" });
    assert.equal(entry.actorEmail, "admin@test.lk");
    assert.equal((await as("post", "/api/newsletter").send({ email: "a@b.lk" })).status, 200);
    assert.equal((await as("post", "/api/newsletter").send({ email: { $gt: "" } })).status, 400);
  });

  test("admin: bulk import is all-or-nothing, order search and review filters", async () => {
    const sample = await makeProduct({ name: "Bulk source" });
    const category = String(sample.category);
    const row = (name, sku) => ({ name, sku, description: "d", price: 10, stock: 3, category, images: ["https://x.test/a.jpg"] });
    const before = (await as("get", "/api/products?paginated=true", admin)).body.total;
    assert.equal((await as("post", "/api/products/bulk", customer).send({ products: [row("X", "BULK-0")] })).status, 403);
    assert.equal((await as("post", "/api/products/bulk", admin).send({ products: [row("A", "BULK-1"), row("B", "BULK-1")] })).status, 409);
    assert.equal((await as("get", "/api/products?paginated=true", admin)).body.total, before, "a rejected file adds nothing");
    assert.equal((await as("post", "/api/products/bulk", admin).send({ products: [row("A", "BULK-1"), row("B", "BULK-2")] })).status, 201);
    assert.equal((await as("get", "/api/logs/inventory", admin)).body.entries.filter((entry) => entry.reason === "created" && entry.change === 3).length >= 2, true);

    const placed = (await checkout([{ productId: sample.productId, quantity: 1 }])).body.order;
    const find = async (query, token = admin) => (await as("get", `/api/orders?paginated=true&${query}`, token)).body.orders;
    assert.deepEqual((await find(`q=${placed.orderId}`)).map((order) => order.orderId), [placed.orderId]);
    assert.equal((await find(`q=${placed.orderId}&status=shipped`)).length, 0);
    assert.equal((await find("q=(((")).length, 0);
    assert.equal((await find(`q=${placed.orderId}`, other)).length, 0, "customers cannot search other orders");

    const guest = await as("post", "/api/reviews").send({ productId: String(sample._id), name: "Guest Buyer", rating: 5, title: "Nice", comment: "Fine" });
    assert.equal(guest.body.review.status, "pending");
    const waiting = async (status) => (await as("get", `/api/reviews/admin/all?status=${status}`, admin)).body.reviews.some((review) => review._id === guest.body.review._id);
    assert.deepEqual([await waiting("pending"), await waiting("approved"), await waiting("deleted")], [true, false, false]);
  });
});
