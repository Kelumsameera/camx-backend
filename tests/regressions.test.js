// The behaviour checked by the first regression suite (CAMX-001 to CAMX-022) that no newer suite covers,
// now against a real database instead of replaced model functions.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { as, checkout, closeDatabase, makeProduct, models, openDatabase, register } from "./helpers.js";
import { deploymentProblems, validateServerConfig } from "../utils/serverConfig.js";
import { logger } from "../utils/logger.js";

describe("Regressions", () => {
  let admin; let customer;
  before(async () => { await openDatabase(); admin = await register("admin@test.lk", "admin"); customer = await register("customer@test.lk"); });
  after(closeDatabase);

  test("CAMX-003: one missing item leaves the stock of every other item untouched", async () => {
    const [plenty, none] = [await makeProduct({ stock: 5 }), await makeProduct({ stock: 0 })];
    assert.ok([400, 409].includes((await checkout([{ productId: plenty.productId, quantity: 2 }, { productId: none.productId, quantity: 1 }])).status));
    assert.equal((await models.Product.findOne({ productId: plenty.productId })).stock, 5);
    assert.equal(await models.Order.countDocuments(), 0);
  });
  test("CAMX-009/010: reports are for staff", async () => {
    for (const path of ["/api/orders/analytics/sales", "/api/orders/analytics/comprehensive", "/api/orders/analytics/dashboard", "/api/analytics/google-analytics"]) assert.deepEqual([(await as("get", path)).status, (await as("get", path, customer)).status], [401, 403], path);
  });
  test("CAMX-011: secrets of an account never leave the server", async () => {
    const all = JSON.stringify((await as("get", "/api/users/all", admin)).body) + JSON.stringify((await as("get", "/api/users/profile", customer)).body);
    assert.match(all, /customer@test\.lk/);
    assert.doesNotMatch(all, /\$2[aby]\$|"password"|mfaSecret|recoveryCodes/);
  });
  test("CAMX-016/017: guest reviews cannot be changed by others, and nobody can claim a purchase", async () => {
    const product = await makeProduct();
    const made = await as("post", "/api/reviews").send({ productId: String(product._id), name: "Guest", rating: 5, title: "Good", comment: "Works very well", verified: true, status: "approved" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const review = await models.Review.findOne({ productId: product._id });
    assert.deepEqual([review.verified, review.status], [false, "pending"]);
    for (const who of [undefined, customer]) {
      assert.equal((await as("put", `/api/reviews/${review._id}`, who).send({ title: "Hacked" })).status, 403);
      assert.equal((await as("delete", `/api/reviews/${review._id}`, who)).status, 403);
    }
  });
  test("deployment settings are checked without printing values", () => {
    const good = { NODE_ENV: "production", SECRET_KEY: "x".repeat(40), CORS_ALLOWED_ORIGINS: "https://a.lk", MONGO_URI: "mongodb://h/camx" };
    assert.equal(validateServerConfig(good), 5000);
    for (const bad of [{ SECRET_KEY: "" }, { SECRET_KEY: "short" }, { CORS_ALLOWED_ORIGINS: "*" }, { CORS_ALLOWED_ORIGINS: "" }, { TRUST_PROXY_HOPS: "true" }]) assert.throws(() => validateServerConfig({ ...good, ...bad }), Error, JSON.stringify(bad));
    const problems = deploymentProblems({ ...good, STOREFRONT_KEY: "tiny-value", PAYHERE_ENABLED: "true" });
    assert.ok(problems.some((line) => line.startsWith("STOREFRONT_KEY")) && problems.some((line) => line.startsWith("PAYHERE_SANDBOX")));
    assert.ok(!problems.join().includes("tiny-value"));
  });
  test("production logs are JSON lines without secrets", (t) => {
    const lines = [];
    t.mock.method(console, "log", (line) => lines.push(line));
    process.env.NODE_ENV = "production";
    try { logger.info("Hello", { token: "abc", nested: { password: "p" }, orderId: "1" }); } finally { process.env.NODE_ENV = "test"; }
    assert.deepEqual({ ...JSON.parse(lines[0]), time: "" }, { time: "", level: "info", message: "Hello", token: "[REDACTED]", nested: { password: "[REDACTED]" }, orderId: "1" });
  });
});
