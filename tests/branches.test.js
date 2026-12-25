import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { as, checkout, closeDatabase, makeProduct, models, openDatabase, register, signIn, stockOf } from "./helpers.js";

const { CashierSession, InventoryLog, Order, Product, SerialNumber, StockTransfer } = models;
let admin; let manager; let cashier; let kandyCashier;
const post = (url, session, body = {}) => as("post", url, session).send(body);
const place = async (product, sku = "") => { const { body } = await as("get", `/api/inventory/levels?q=${product.productId}`, manager); return body.entries.find((entry) => entry.productId === product.productId && entry.variantSku === sku).locations; };
const ask = (product, quantity, extra = {}) => post("/api/inventory/transfers", manager, { from: "main", to: "kandy", ...extra, items: [{ productId: product.productId, quantity, serials: extra.serials, variantSku: extra.variantSku }] });
const send = async (product, quantity, extra) => { const { body } = await ask(product, quantity, extra); const result = await post(`/api/inventory/transfers/${body.number}/send`, manager); assert.equal(result.status, 200, JSON.stringify(result.body)); return body.number; };
const receive = (number, product, received, extra = {}) => post(`/api/inventory/transfers/${number}/receive`, manager, { note: extra.note, items: [{ productId: product.productId, received, ...extra }] });
const ship = async (product, quantity, extra) => { const number = await send(product, quantity, extra); const result = await receive(number, product, quantity, extra); assert.equal(result.status, 200, JSON.stringify(result.body)); return number; };
const sell = (product, quantity, session, extra = {}) => as("post", "/api/orders/pos/checkout", session).set("Idempotency-Key", crypto.randomUUID()).send({ items: [{ productId: product.productId, quantity, ...extra }], paymentMethod: "CASH", customerName: "Walk-in" });

describe("Branches, warehouses and transfers", () => {
  before(async () => {
    await openDatabase();
    admin = await register("admin@test.lk", "admin");
    manager = await register("manager@test.lk", "manager");
    cashier = await register("cashier@test.lk", "cashier");
    await register("kandy@test.lk", "cashier");
    for (const [code, name, kind] of [["kandy", "Kandy", "store"], ["depot", "Depot", "warehouse"]]) assert.equal((await post("/api/inventory/locations", admin, { code, name, kind })).status, 201);
    assert.equal((await as("put", "/api/users/location/kandy@test.lk", admin).send({ location: "kandy" })).status, 200);
    kandyCashier = await signIn("kandy@test.lk");
  });
  after(closeDatabase);

  test("only an administrator changes locations, and the main store always exists", async () => {
    assert.equal((await post("/api/inventory/locations", manager, { code: "galle", name: "Galle" })).status, 403);
    assert.equal((await post("/api/inventory/locations", admin, { code: "main", name: "Again" })).status, 409);
    assert.equal((await post("/api/inventory/locations", admin, { code: "Bad code!", name: "X" })).status, 400);
    assert.equal((await as("put", "/api/inventory/locations/main", admin).send({ name: "Head office", active: false })).status, 400);
    const list = (await as("get", "/api/inventory/locations", cashier)).body;
    assert.deepEqual(list.map((entry) => entry.code), ["main", "kandy", "depot"]);
    assert.equal((await as("get", "/api/inventory/transfers", cashier)).status, 403);
  });

  test("a product from before branches is held by the main store and customers never see branch counts", async () => {
    const product = await makeProduct({ stock: 9 });
    assert.deepEqual(await place(product), { main: 9 });
    await ship(product, 4);
    assert.deepEqual(await place(product), { main: 5, kandy: 4 });
    assert.equal(await stockOf(product), 9);
    const shown = (await as("get", `/api/products/${product.productId}`)).body;
    assert.equal(shown.stock, 9);
    assert.equal(shown.stockElsewhere, undefined);
  });

  test("goods on the way cannot be sold, and arrive once", async () => {
    const product = await makeProduct({ stock: 6 });
    const number = await send(product, 6);
    assert.equal(await stockOf(product), 0);
    assert.equal((await checkout([{ productId: product.productId, quantity: 1 }])).status, 400);
    assert.equal((await as("get", "/api/inventory/valuation", manager)).body.inTransit.units >= 6, true);
    const both = await Promise.all([receive(number, product, 6), receive(number, product, 6)]);
    assert.deepEqual(both.map((result) => result.status).sort(), [200, 409]);
    assert.deepEqual(await place(product), { main: 0, kandy: 6 });
    assert.equal((await Product.findOne({ productId: product.productId })).isAvailable, true);
    assert.equal(await InventoryLog.countDocuments({ productId: product.productId, reference: number }), 2);
  });

  test("two transfers cannot take the same goods, and a cancelled one comes back", async () => {
    const product = await makeProduct({ stock: 5 });
    const [a, b] = [(await ask(product, 4)).body.number, (await ask(product, 4)).body.number];
    const results = await Promise.all([a, b].map((number) => post(`/api/inventory/transfers/${number}/send`, manager)));
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    const sent = results.find((result) => result.status === 200).body.number;
    assert.equal(await stockOf(product), 1);
    assert.equal((await post(`/api/inventory/transfers/${sent}/cancel`, manager)).status, 200);
    assert.deepEqual(await place(product), { main: 5 });
    assert.equal((await receive(sent, product, 4)).status, 409);
  });

  test("missing goods need an explanation and are not put into stock", async () => {
    const product = await makeProduct({ stock: 10 });
    const number = await send(product, 5);
    assert.equal((await receive(number, product, 6)).status, 400);
    assert.equal((await receive(number, product, 3)).status, 400);
    assert.equal(await stockOf(product), 5, "a refused receipt changes nothing");
    assert.equal((await receive(number, product, 3, { note: "Two broken" })).status, 200);
    assert.deepEqual(await place(product), { main: 5, kandy: 3 });
  });

  test("options keep separate counts at each location", async () => {
    const product = await makeProduct({ stock: 7, variants: [{ sku: "RED", name: "Red", price: 10, stock: 4 }, { sku: "BLUE", name: "Blue", price: 10, stock: 3 }] });
    await ship(product, 2, { variantSku: "RED" });
    assert.deepEqual([await place(product, "RED"), await place(product, "BLUE")], [{ main: 2, kandy: 2 }, { main: 3 }]);
    assert.equal((await ask(product, 4, { variantSku: "RED", from: "depot" })).status, 201);
  });

  test("a till sells only what its own branch has", async () => {
    const product = await makeProduct({ stock: 5 });
    await ship(product, 2);
    const open = (session, location) => post("/api/pos/session/open", session, { openingCash: 0, location });
    assert.equal((await open(kandyCashier, "main")).status, 403, "assigned to Kandy");
    assert.equal((await open(cashier, "depot")).status, 400, "a warehouse has no till");
    assert.equal((await open(kandyCashier)).body.location, "kandy");
    assert.equal((await open(cashier)).body.location, "main");
    const sales = await Promise.all([1, 2, 3].map(() => sell(product, 1, kandyCashier)));
    assert.equal(sales.filter((sale) => sale.status === 201).length, 2);
    assert.deepEqual(await place(product), { main: 3 });
    assert.equal((await sell(product, 4, cashier)).status, 400);
    const order = await Order.findOne({ orderId: sales.find((sale) => sale.status === 201).body.order.orderId });
    assert.equal(order.location, "kandy");
    const till = (await as("get", "/api/pos/stock", kandyCashier)).body;
    assert.equal(till.location, "kandy");
    assert.deepEqual(till.levels.find((entry) => entry[0] === product.productId), [product.productId, "", 0]);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" }).format(new Date());
    const report = (await as("get", `/api/pos/report?from=${day}&to=${day}&location=kandy`, manager)).body;
    assert.equal(report.totals.sales, 2);
    assert.equal(report.locations[0].name, "Kandy");
    assert.equal((await as("put", "/api/inventory/locations/kandy", admin).send({ name: "Kandy", active: false })).status, 409, "its till is open");
  });

  test("an online order is filled from one place when it can be, and goes back there when cancelled", async () => {
    const product = await makeProduct({ stock: 6 });
    await ship(product, 4);
    const buy = async (quantity) => { const { status, body } = await checkout([{ productId: product.productId, quantity }]); assert.equal(status, 201, JSON.stringify(body)); assert.equal(body.order.items[0].locations, undefined); return body.order.orderId; };
    const cancel = (orderId) => as("put", `/api/orders/${orderId}`, admin).send({ status: "cancelled" });
    const parts = async (orderId) => (await Order.findOne({ orderId })).toObject().items[0].locations;
    const three = await buy(3);
    assert.deepEqual(await parts(three), [{ location: "kandy", quantity: 3 }]);
    assert.deepEqual(await place(product), { main: 2, kandy: 1 });
    assert.equal((await cancel(three)).status, 200);
    assert.deepEqual(await place(product), { main: 2, kandy: 4 });
    const five = await buy(5);
    assert.deepEqual(await parts(five), [{ location: "main", quantity: 2 }, { location: "kandy", quantity: 3 }]);
    assert.equal((await cancel(five)).status, 200);
    assert.deepEqual(await place(product), { main: 2, kandy: 4 });
  });

  test("online orders and tills together never sell more than there is", async () => {
    const product = await makeProduct({ stock: 6 });
    await ship(product, 3);
    const results = await Promise.all([...Array(5).keys()].flatMap(() => [checkout([{ productId: product.productId, quantity: 1 }]), sell(product, 1, kandyCashier)]));
    const sold = results.filter((result) => result.status === 201).length;
    assert.equal(await stockOf(product), 6 - sold);
    const held = await place(product);
    assert.ok(Object.values(held).every((quantity) => quantity >= 0), JSON.stringify(held));
    assert.equal(Object.values(held).reduce((sum, quantity) => sum + quantity, 0), 6 - sold);
  });

  test("serial numbers travel with the goods", async () => {
    const product = await makeProduct({ stock: 0, trackSerials: true });
    const adjustment = (await post("/api/inventory/adjustments", manager, { type: "correction", change: 3, serials: ["B1", "B2", "B3"], reason: "Counted", productId: product.productId })).body.number;
    assert.equal((await post(`/api/inventory/adjustments/${adjustment}/approve`, admin)).status, 200);
    const bare = (await ask(product, 1)).body.number;
    assert.equal((await post(`/api/inventory/transfers/${bare}/send`, manager)).status, 400);
    const number = await send(product, 2, { serials: ["B1", "B2"] });
    assert.equal((await sell(product, 1, cashier, { serials: ["B1"] })).status, 409, "on the way");
    assert.equal((await receive(number, product, 1, { note: "One lost", serials: ["B3"] })).status, 400);
    assert.equal((await receive(number, product, 1, { note: "One lost", serials: ["B1"] })).status, 200);
    assert.deepEqual((await SerialNumber.find({ productId: product.productId }).sort({ serial: 1 })).map((unit) => [unit.status, unit.location]), [["in_stock", "kandy"], ["missing", "main"], ["in_stock", "main"]]);
    assert.equal((await sell(product, 1, kandyCashier, { serials: ["B3"] })).status, 409, "kept at the main store");
    assert.equal((await sell(product, 1, kandyCashier, { serials: ["B1"] })).status, 201);
  });

  test("adjustments and deliveries belong to a location", async () => {
    const product = await makeProduct({ stock: 2 });
    const adjust = async (change, location) => { const { body } = await post("/api/inventory/adjustments", manager, { type: "correction", change, location, reason: "Counted", productId: product.productId }); return post(`/api/inventory/adjustments/${body.number}/approve`, admin); };
    assert.equal((await adjust(5, "depot")).status, 200);
    assert.deepEqual(await place(product), { main: 2, depot: 5 });
    assert.equal((await adjust(-3)).status, 409, "the main store has only two");
    assert.equal((await adjust(-3, "depot")).status, 200);
    assert.equal((await as("put", "/api/inventory/locations/depot", admin).send({ name: "Depot", kind: "warehouse", active: false })).status, 409, "it still holds goods");
    const supplier = (await post("/api/purchasing/suppliers", manager, { name: "Branch supplier" })).body._id;
    const { number } = (await post("/api/purchasing/orders", manager, { supplier, items: [{ productId: product.productId, quantity: 4, unitCost: 100 }] })).body;
    await post(`/api/purchasing/orders/${number}/status`, manager, { status: "ordered" });
    assert.equal((await post(`/api/purchasing/orders/${number}/receive`, manager, { key: crypto.randomUUID(), location: "depot", items: [{ productId: product.productId, quantity: 4 }] })).status, 201);
    assert.deepEqual(await place(product), { main: 2, depot: 6 });
  });

  test("editing a product never undoes a sale or hides goods at a branch", async () => {
    const product = await makeProduct({ stock: 8 });
    await ship(product, 3);
    const edit = (body) => as("put", `/api/products/${product.productId}`, admin).send(body);
    assert.equal((await checkout([{ productId: product.productId, quantity: 1 }])).status, 201);
    assert.equal((await edit({ name: "New name", stock: 8, stockBefore: 8 })).status, 200);
    assert.equal(await stockOf(product), 7, "the number was not edited, so the sale stays");
    assert.equal((await edit({ stock: 20, stockBefore: 8 })).status, 409);
    assert.equal((await edit({ stock: 2 })).status, 409, "three are in Kandy");
    assert.equal((await edit({ stock: 9, stockBefore: 7 })).status, 200);
    assert.deepEqual(await place(product), { main: 6, kandy: 3 });
  });
});
