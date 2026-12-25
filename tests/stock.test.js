import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { as, checkout, closeDatabase, makeProduct, models, openDatabase, register, stockOf } from "./helpers.js";

const { CashierSession, InventoryLog, Order, PaymentTransaction, Product, SerialNumber } = models;
let admin; let manager; let second; let cashier; let customer;
const sell = (product, quantity, session = cashier, extra = {}) => as("post", "/api/orders/pos/checkout", session).set("Idempotency-Key", crypto.randomUUID()).send({ items: [{ productId: product.productId, quantity, serials: extra.serials }], paymentMethod: extra.method || "CASH", customerName: "Walk-in" });
const purchase = async (product, quantity, unitCost = 500) => {
  const supplier = await as("post", "/api/purchasing/suppliers", manager).send({ name: `Supplier ${crypto.randomUUID()}` });
  const order = await as("post", "/api/purchasing/orders", manager).send({ supplier: supplier.body._id, items: [{ productId: product.productId, quantity, unitCost }] });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  return order.body.number;
};
const receive = (number, product, quantity, extra = {}) => as("post", `/api/purchasing/orders/${number}/receive`, manager).send({ key: extra.key || crypto.randomUUID(), items: [{ productId: product.productId, quantity, ...extra }] });

describe("Stock, purchasing and tills", () => {
  before(async () => {
    await openDatabase();
    customer = await register("customer@test.lk");
    admin = await register("admin@test.lk", "admin");
    manager = await register("manager@test.lk", "manager");
    second = await register("second@test.lk", "manager");
    cashier = await register("cashier@test.lk", "cashier");
  });
  after(closeDatabase);

  test("staff only reach what their role allows", async () => {
    for (const [path, session, status] of [["/api/purchasing/orders", cashier, 403], ["/api/inventory/valuation", customer, 403], ["/api/pos/session", customer, 403], ["/api/pos/report?from=2026-01-01&to=2026-01-02", cashier, 403], ["/api/pos/session", undefined, 401], ["/api/purchasing/orders", manager, 200]]) assert.equal((await as("get", path, session)).status, status, path);
  });

  test("goods are received once, never more than ordered, and set the average cost", async () => {
    const product = await makeProduct({ stock: 10, costPrice: 400 });
    const number = await purchase(product, 10, 600);
    assert.equal((await receive(number, product, 5)).status, 409, "a draft was not placed yet");
    assert.equal((await as("post", `/api/purchasing/orders/${number}/status`, manager).send({ status: "ordered" })).status, 200);
    const key = crypto.randomUUID();
    const repeated = await Promise.all([receive(number, product, 6, { key }), receive(number, product, 6, { key })]);
    assert.ok(repeated.some((result) => result.status === 201), JSON.stringify(repeated.map((result) => result.body)));
    assert.equal(await stockOf(product), 16);
    assert.equal((await receive(number, product, 5)).status, 409);
    const both = await Promise.all([receive(number, product, 4), receive(number, product, 4)]);
    assert.equal(both.filter((result) => result.status === 201).length, 1);
    assert.equal(await stockOf(product), 20);
    assert.equal((await Product.findOne({ productId: product.productId }).select("+costPrice")).costPrice, 500);
    assert.equal((await as("get", `/api/purchasing/orders/${number}`, manager)).body.status, "received");
    assert.equal(await InventoryLog.countDocuments({ productId: product.productId, reason: "received" }), 2);
  });

  test("an adjustment moves stock only after a second person approves it", async () => {
    const product = await makeProduct({ stock: 5 });
    const ask = async (change, type = "damaged") => as("post", "/api/inventory/adjustments", manager).send({ type, change, reason: "Broken in transit", productId: product.productId });
    assert.equal((await ask(2)).status, 400);
    const { number } = (await ask(-2)).body;
    assert.equal(await stockOf(product), 5);
    const approve = (id, session) => as("post", `/api/inventory/adjustments/${id}/approve`, session);
    assert.equal((await approve(number, manager)).status, 403);
    const results = await Promise.all([approve(number, second), approve(number, admin)]);
    assert.equal(results.filter((result) => result.status === 200).length, 1);
    assert.equal(await stockOf(product), 3);
    const tooMany = (await ask(-9)).body.number;
    assert.equal((await approve(tooMany, second)).status, 409);
    assert.equal(await stockOf(product), 3, "stock can never go below zero");
    assert.equal((await as("post", `/api/inventory/adjustments/${tooMany}/reject`, second)).status, 200);
  });

  test("a sale needs an open till, and the drawer is reconciled when it closes", async () => {
    const product = await makeProduct({ stock: 10 });
    assert.equal((await sell(product, 1)).status, 409);
    assert.equal(await stockOf(product), 10);
    const open = () => as("post", "/api/pos/session/open", cashier).send({ openingCash: 5000 });
    assert.deepEqual([(await open()).status, (await open()).status], [201, 409]);
    const sale = await sell(product, 2);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    assert.equal((await sell(product, 1, cashier, { method: "CARD" })).status, 201);
    assert.equal((await PaymentTransaction.findOne({ orderId: sale.body.order.orderId })).provider, "cash");
    await as("post", "/api/pos/session/cash", cashier).send({ type: "out", amount: 500.5, reason: "Courier" });
    const closed = await as("post", "/api/pos/session/close", cashier).send({ countedCash: 6400 });
    assert.deepEqual([closed.body.cash, closed.body.card, closed.body.expected, closed.body.difference], [2000, 1000, 6499.5, -99.5], JSON.stringify(closed.body));
    assert.equal((await sell(product, 1)).status, 409);
    const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
    const report = (await as("get", `/api/pos/report?from=${today}&to=${today}`, manager)).body;
    assert.deepEqual([report.totals.sales, report.totals.total, report.methods.length], [2, 3000, 2]);
  });

  test("till and website share stock and never oversell", async () => {
    const product = await makeProduct({ stock: 5 });
    await as("post", "/api/pos/session/open", cashier).send({ openingCash: 0 });
    const results = await Promise.all([...Array(5)].flatMap(() => [sell(product, 1), checkout([{ productId: product.productId, quantity: 1 }])]));
    const sold = results.filter((result) => result.status === 201).length;
    assert.equal(sold, 5, JSON.stringify(results.map((result) => [result.status, result.body.message])));
    assert.equal(await stockOf(product), 0);
    const session = await CashierSession.findOne({ cashierEmail: "cashier@test.lk", status: "open" });
    assert.equal(session.cashCents, (await Order.countDocuments({ tillSession: session._id })) * 100000);
  });

  test("serial numbers follow a unit from receipt to sale and back", async () => {
    const product = await makeProduct({ stock: 0, trackSerials: true, warranty: { months: 12, type: "store" } });
    const number = await purchase(product, 2);
    await as("post", `/api/purchasing/orders/${number}/status`, manager).send({ status: "ordered" });
    assert.equal((await receive(number, product, 2, { serials: ["sn-1"] })).status, 400);
    assert.equal(await stockOf(product), 0);
    assert.equal((await receive(number, product, 2, { serials: ["sn-1", "sn-2"] })).status, 201);
    assert.equal((await sell(product, 1)).status, 400);
    const sale = await sell(product, 1, cashier, { serials: ["SN-1"] });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const unit = await SerialNumber.findOne({ serial: "SN-1", productId: product.productId });
    assert.equal(unit.status, "sold");
    assert.ok(unit.warrantyUntil > new Date(Date.now() + 360 * 86400000));
    assert.equal((await sell(product, 1, cashier, { serials: ["SN-1"] })).status, 409, "one unit cannot be sold twice");
    assert.equal(await stockOf(product), 1);

    const { orderId } = (await checkout([{ productId: product.productId, quantity: 1 }])).body.order;
    const assign = (serials) => as("post", `/api/inventory/orders/${orderId}/serials`, manager).send({ productId: product.productId, serials });
    assert.equal((await assign(["SN-2"])).status, 409);
    await as("put", `/api/orders/${orderId}`, manager).send({ status: "confirmed" });
    assert.equal((await assign(["SN-2"])).status, 200);
    assert.equal((await as("get", "/api/inventory/serials?q=sn-2", manager)).body.entries[0].orderId, orderId);
    assert.equal((await as("put", `/api/orders/${orderId}`, manager).send({ status: "cancelled" })).status, 200);
    assert.equal((await SerialNumber.findOne({ serial: "SN-2" })).status, "in_stock");
  });

  test("in-store barcodes are valid and valuation counts missing costs", async () => {
    const product = await makeProduct({ stock: 2, costPrice: 100 });
    const { barcode } = (await as("post", `/api/inventory/barcodes/${product.productId}`, manager)).body;
    assert.equal([...barcode].reduce((sum, digit, index) => sum + Number(digit) * (index % 2 ? 3 : 1), 0) % 10, 0);
    assert.equal((await as("post", `/api/inventory/barcodes/${product.productId}`, manager)).status, 409);
    const value = (await as("get", "/api/inventory/valuation", manager)).body;
    assert.ok(value.withoutCost > 0 && value.cost >= 200 && value.retail >= 2000);
  });

  test("receipt settings are validated", async () => {
    assert.equal((await as("get", "/api/pos/receipt", cashier)).body.width, 80);
    const body = { width: 58, header: "Shop", footer: "Thanks", showBarcode: false };
    assert.deepEqual([(await as("put", "/api/pos/receipt", cashier).send(body)).status, (await as("put", "/api/pos/receipt", manager).send({ ...body, width: 70 })).status, (await as("put", "/api/pos/receipt", manager).send(body)).body.width], [403, 400, 58]);
  });
});
