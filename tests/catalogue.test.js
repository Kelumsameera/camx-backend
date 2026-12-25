import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { as, checkout, closeDatabase, makeProduct, models, openDatabase, register, stockOf } from "./helpers.js";
import { sendStockAlerts } from "../controllers/catalogueController.js";

const { EmailJob, InventoryLog, Order, Product, Quote, StockAlert } = models;
let admin; let cashier; let customer; let other;
const edit = (product, body, session = admin) => as("put", `/api/products/${product.productId}`, session).send(body);
const find = (product) => Product.findOne({ productId: product.productId }).lean();
const person = { name: "Nimal", email: "nimal@test.lk", phone: "0771234567", address: "1 Test Rd", city: "Colombo", district: "Colombo" };

describe("Electronics catalogue and quotations", () => {
  before(async () => {
    await openDatabase();
    customer = await register("customer@test.lk");
    other = await register("other@test.lk");
    admin = await register("admin@test.lk", "admin");
    cashier = await register("cashier@test.lk", "cashier");
  });
  after(closeDatabase);

  test("details are stored as entered and unsafe input is refused", async () => {
    const product = await makeProduct();
    const saved = await edit(product, {
      attributes: [{ name: "Resolution", value: "3MP" }, { name: "", value: "x" }], warranty: { months: 12, type: "store" }, condition: "new",
      compatibility: [{ item: "Alexa", status: "perhaps" }], videos: ["https://youtu.be/abcdefghijk"], documents: [{ title: "Manual", url: "https://example.com/a.pdf" }],
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const now = await find(product);
    assert.deepEqual(now.attributes, [{ name: "Resolution", value: "3MP" }]);
    assert.equal(now.compatibility[0].status, "unknown", "anything but yes or no stays unknown");
    assert.deepEqual([now.warranty.months, now.condition, now.videos[0]], [12, "new", "abcdefghijk"]);
    assert.equal((await edit(product, { documents: [{ title: "x", url: "javascript:alert(1)" }] })).status, 400);
    assert.equal((await edit(product, { videos: ["https://evil.example/abcdefghijk"] })).status, 400);
    assert.equal((await edit(product, { bundleItems: [{ productId: product.productId, quantity: 1 }] })).status, 400);
    assert.equal((await edit(product, { condition: "new" }, cashier)).status, 403);
    assert.equal((await find(product)).attributes.length, 1, "other edits leave the details alone");
  });

  test("accessories come from staff and bought together from real orders", async () => {
    const [main, extra, partner] = [await makeProduct(), await makeProduct(), await makeProduct()];
    await edit(main, { accessories: [extra.productId] });
    const read = async () => (await as("get", `/api/products/${main.productId}/related`)).body;
    assert.deepEqual((await read()).boughtTogether, []);
    for (let i = 0; i < 2; i += 1) assert.equal((await checkout([{ productId: main.productId, quantity: 1 }, { productId: partner.productId, quantity: 1 }])).status, 201);
    const result = await read();
    assert.deepEqual([result.accessories[0].productId, result.boughtTogether[0].productId], [extra.productId, partner.productId]);
    assert.equal(result.accessories[0].costPrice, undefined);
  });

  test("packing a bundle moves component stock, all or nothing", async () => {
    const [box, a, b] = [await makeProduct({ stock: 0 }), await makeProduct({ stock: 10 }), await makeProduct({ stock: 3 })];
    await edit(box, { bundleItems: [{ productId: a.productId, quantity: 2 }, { productId: b.productId, quantity: 1 }] });
    const pack = (quantity) => as("post", `/api/products/${box.productId}/assemble`, admin).send({ quantity });
    assert.equal((await pack(4)).status, 409);
    assert.deepEqual([await stockOf(box), await stockOf(a), await stockOf(b)], [0, 10, 3]);
    assert.equal((await pack(3)).status, 200);
    assert.equal((await pack(-1)).status, 200);
    assert.deepEqual([await stockOf(box), await stockOf(a), await stockOf(b)], [2, 6, 1]);
    assert.equal(await InventoryLog.countDocuments({ reason: "bundle", reference: box.productId }), 6);
  });

  test("a back-in-stock alert is sent exactly once", async () => {
    const product = await makeProduct({ stock: 0 });
    const alert = () => as("post", `/api/products/${product.productId}/alert`).send({ email: "Wait@test.lk" });
    assert.deepEqual([(await alert()).status, (await alert()).status], [200, 200]);
    assert.equal(await StockAlert.countDocuments({ productId: product.productId }), 1);
    await sendStockAlerts();
    assert.equal(await EmailJob.countDocuments({ template: "back_in_stock", reference: product.productId }), 0);
    await edit(product, { stock: 5 });
    await Promise.allSettled([sendStockAlerts(), sendStockAlerts()]);
    await sendStockAlerts();
    assert.equal(await EmailJob.countDocuments({ template: "back_in_stock", reference: product.productId }), 1);
    assert.equal((await alert()).status, 409);
  });

  test("pre-orders are limited and take stock only when it has arrived", async () => {
    const product = await makeProduct({ stock: 0 });
    await edit(product, { preorder: { enabled: true, remaining: 3 } });
    const buy = (quantity) => checkout([{ productId: product.productId, quantity }]);
    const results = await Promise.all([buy(2), buy(2)]);
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 400]);
    const { orderId } = results.find((result) => result.status === 201).body.order;
    const move = (status) => as("put", `/api/orders/${orderId}`, admin).send({ status });
    assert.equal((await move("confirmed")).status, 200);
    assert.equal((await move("processing")).status, 409);
    assert.equal((await Order.findOne({ orderId })).status, "confirmed");
    await edit(product, { stock: 5 });
    assert.equal((await edit(product, { preorder: { enabled: true, note: "Soon" } })).status, 200);
    assert.equal((await find(product)).preorder.remaining, 1, "an edit that leaves out the places keeps them");
    assert.equal((await move("processing")).status, 200);
    assert.equal(await stockOf(product), 3);
    const second = (await buy(3)).body.order.orderId;
    assert.equal(await stockOf(product), 0);
    const waiting = (await buy(1)).body.order.orderId;
    assert.equal((await find(product)).preorder.remaining, 0);
    for (const id of [second, waiting]) assert.equal((await as("put", `/api/orders/${id}`, admin).send({ status: "cancelled" })).status, 200);
    assert.deepEqual([await stockOf(product), (await find(product)).preorder.remaining], [3, 1]);
  });

  test("a quotation goes from request to one order at the agreed price", async () => {
    const product = await makeProduct({ stock: 20 });
    const asked = await as("post", "/api/quotes").send({ ...person, items: [{ productId: product.productId, quantity: 10, unitPrice: 1 }], kind: "bulk" });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const { number, key } = asked.body;
    const read = (query = "", session) => as("get", `/api/quotes/${number}${query}`, session);
    assert.equal((await read(`?key=${key}`)).body.items[0].unitPrice, null, "a customer cannot set a price");
    assert.deepEqual([(await read()).status, (await read("?key=wrong")).status, (await read("", other)).status], [404, 404, 404]);
    const answer = (value) => as("post", `/api/quotes/${number}/answer`).send({ key, answer: value });
    assert.equal((await answer("accept")).status, 409);
    const body = { customer: person, items: [{ productId: product.productId, quantity: 10, unitPrice: 900 }], discount: 500, delivery: 250, validUntil: new Date(Date.now() + 86400000), send: true };
    assert.equal((await as("put", `/api/quotes/${number}`, customer).send(body)).status, 403);
    const sent = await as("put", `/api/quotes/${number}`, admin).send(body);
    assert.equal(sent.body.total, 8750, JSON.stringify(sent.body));
    const order = () => as("post", `/api/quotes/${number}/order`, admin);
    assert.equal((await order()).status, 409);
    assert.equal((await answer("accept")).status, 200);
    assert.equal((await answer("decline")).status, 409);
    const made = await Promise.all([order(), order()]);
    assert.ok(made.some((result) => result.status === 201), JSON.stringify(made.map((result) => result.body)));
    assert.equal(new Set((await Order.find({ notes: `Quotation ${number}` })).map((entry) => entry.orderId)).size, 1);
    assert.equal((await Order.findOne({ notes: `Quotation ${number}` })).total, 8750);
    assert.equal(await stockOf(product), 10);
    assert.equal((await as("put", `/api/quotes/${number}`, admin).send(body)).status, 409);
  });

  test("an expired quotation cannot be accepted", async () => {
    const product = await makeProduct();
    const { number, key } = (await as("post", "/api/quotes", customer).send({ ...person, items: [{ productId: product.productId, quantity: 1 }] })).body;
    await Quote.updateOne({ number }, { $set: { status: "sent", validUntil: new Date(Date.now() - 1000) } });
    assert.equal((await as("post", `/api/quotes/${number}/answer`).send({ key, answer: "accept" })).status, 409);
    assert.equal((await as("get", "/api/quotes/mine", customer)).body.length, 1);
    assert.equal((await as("get", "/api/quotes/mine", other)).body.length, 0);
  });

  test("specification templates are staff only and unique", async () => {
    const make = (session) => as("post", "/api/products/spec-templates", session).send({ name: "Camera", fields: ["Resolution", "Lens"] });
    assert.deepEqual([(await make(customer)).status, (await make(admin)).status, (await make(admin)).status], [403, 201, 409]);
  });
});
