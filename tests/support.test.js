import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { as, checkout, closeDatabase, makeProduct, models, openDatabase, register, stockOf } from "./helpers.js";

const { EmailJob, Order, SerialNumber, Ticket } = models;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
let admin; let support; let customer; let other;
const ask = (body, session) => as("post", "/api/support/tickets", session).send({ type: "question", name: "Nimal", email: "nimal@test.lk", subject: "Help", message: "How do I reset the camera?", ...body });
const upload = (path, data, session) => as("post", path, session).set("Content-Type", "image/png").set("X-File-Name", encodeURIComponent("ඡායාරූපය.png")).send(data);
const claim = (number, stage, body = {}, session = admin) => as("post", `/api/support/tickets/${number}/claim`, session).send({ stage, note: "Please bring it to the shop.", ...body });
async function delivered(product, session = customer) {
  const { orderId } = (await checkout([{ productId: product.productId, quantity: 1 }], { email: "customer@test.lk" }, session)).body.order;
  for (const status of ["confirmed", "processing", "shipped", "delivered"]) assert.equal((await as("put", `/api/orders/${orderId}`, admin).send({ status })).status, 200);
  return orderId;
}

describe("Support, warranty and returns", () => {
  before(async () => {
    await openDatabase();
    customer = await register("customer@test.lk");
    other = await register("other@test.lk");
    admin = await register("admin@test.lk", "admin");
    support = await register("support@test.lk", "support");
  });
  after(closeDatabase);

  test("a guest reaches a ticket only with its secret link and never sees internal notes", async () => {
    const made = await ask();
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const { number, key } = made.body;
    const path = `/api/support/tickets/${number}`;
    assert.deepEqual([(await as("get", path)).status, (await as("get", `${path}?key=${"a".repeat(40)}`)).status, (await as("get", path, other)).status, (await as("get", `${path}?key=${key}`)).status], [404, 404, 404, 200]);
    await as("post", `${path}/messages`, support).send({ message: "Angry customer", internal: true });
    await as("post", `${path}/messages`, support).send({ message: "Hold the <script>x</script>button for ten seconds." });
    const seen = (await as("get", `${path}?key=${key}`)).body;
    assert.equal(seen.messages.length, 2);
    assert.equal(seen.status, "waiting");
    assert.ok(!JSON.stringify(seen).includes("support@test.lk") && !JSON.stringify(seen).includes("Angry") && !JSON.stringify(seen).includes("<script>"));
    assert.equal(await EmailJob.countDocuments({ reference: number, template: "ticket_reply" }), 1);
    assert.equal((await as("post", `${path}/messages?key=${key}`).send({ message: "Thanks, still broken" })).body.status, "open");
    assert.equal((await as("get", "/api/support/tickets", customer)).status, 403);
    assert.equal((await as("get", "/api/support/tickets?q=nimal", support)).body.entries[0].number, number);
  });

  test("attachments are checked by content and stay private", async () => {
    const { number, key } = (await ask()).body;
    const path = `/api/support/tickets/${number}/files`;
    assert.equal((await upload(`${path}?key=${key}`, Buffer.from("<html><script>alert(1)</script></html>"))).status, 400);
    assert.equal((await upload(path, PNG)).status, 404);
    assert.equal((await upload(`${path}?key=${key}`, Buffer.alloc(6 * 1024 * 1024))).status, 413);
    const saved = await upload(`${path}?key=${key}`, PNG);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const { id, name } = saved.body.messages[0].files[0];
    assert.equal(name, "ඡායාරූපය.png");
    assert.equal((await as("get", `${path}/${id}`, other)).status, 404);
    const file = await as("get", `${path}/${id}?key=${key}`);
    assert.deepEqual([file.status, file.headers["content-type"], file.headers["x-content-type-options"]], [200, "image/png", "nosniff"]);
    assert.match(file.headers["content-security-policy"], /sandbox/);
    assert.deepEqual(file.body, PNG);
    for (let i = 0; i < 4; i += 1) assert.equal((await upload(`${path}?key=${key}`, PNG)).status, 201);
    assert.equal((await upload(`${path}?key=${key}`, PNG)).status, 409);
    assert.equal(await mongoose.connection.db.collection("ticketFiles.files").countDocuments({ "metadata.ticket": number }), 5);
  });

  test("replies sent at the same moment are all kept", async () => {
    const { number } = (await ask()).body;
    const results = await Promise.all(["one", "two", "three"].map((message) => as("post", `/api/support/tickets/${number}/messages`, support).send({ message })));
    assert.deepEqual(results.map((result) => result.status), [201, 201, 201]);
    assert.equal((await Ticket.findOne({ number })).messages.length, 4);
  });

  test("a warranty claim needs the customer's own delivered order and follows its steps", async () => {
    const product = await makeProduct({ warranty: { months: 12, type: "store" } });
    const orderId = await delivered(product);
    const body = { type: "warranty", orderId, productId: product.productId, reason: "defective", message: "It no longer turns on." };
    assert.equal((await ask(body, other)).status, 400, "someone else's order");
    assert.equal((await ask({ ...body, email: "wrong@test.lk" })).status, 400);
    const made = await ask(body, customer);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.claim.warranty, "valid");
    const { number } = made.body;
    assert.equal((await claim(number, "approved", {}, support)).status, 403);
    assert.equal((await claim(number, "done", { resolution: "repaired" })).status, 409);
    assert.match((await claim(number, "approved")).body.claim.rma, /^RMA-/);
    assert.equal((await claim(number, "received", {}, support)).status, 200);
    assert.equal((await claim(number, "supplier", {}, support)).status, 200);
    assert.equal((await claim(number, "done", { resolution: "replaced" }, support)).body.status, "resolved");
    assert.equal((await Order.findOne({ orderId })).status, "delivered", "a warranty claim does not return the order");
    assert.equal(await EmailJob.countDocuments({ reference: number, template: /^claim_/ }), 4);
  });

  test("warranty dates come from the sale and unknown stays unknown", async () => {
    const product = await makeProduct();
    await SerialNumber.create({ serial: "OLD-1", productId: product.productId, productName: product.name, status: "sold", soldAt: new Date("2024-01-01"), warrantyUntil: new Date("2025-01-01") });
    const make = (serial) => ask({ type: "warranty", serial, reason: "defective", message: "It no longer turns on." });
    assert.equal((await make("old-1")).body.claim.warranty, "ended");
    assert.equal((await make("NEVER-SEEN")).body.claim.warranty, "unknown");
  });

  test("a return request opens a ticket, and receiving it returns the order and its stock once", async () => {
    const product = await makeProduct({ stock: 5 });
    const orderId = await delivered(product);
    const request = () => as("post", `/api/orders/${orderId}/return`, customer).send({ reason: "The box was crushed", category: "damaged" });
    const both = await Promise.all([request(), request()]);
    assert.equal(both.filter((result) => result.status === 200).length, 1);
    const tickets = await Ticket.find({ orderId });
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0].claim.reason, "damaged");
    const { number } = tickets[0];
    assert.equal((await claim(number, "approved")).status, 200);
    assert.equal((await Order.findOne({ orderId })).returnRequest.status, "Approved");
    assert.equal((await claim(number, "received", { restock: true })).status, 200);
    assert.deepEqual([(await Order.findOne({ orderId })).status, await stockOf(product)], ["returned", 5]);
    assert.equal((await claim(number, "received", { restock: true })).status, 409);
  });

  test("part of an order can come back while the rest stays with the customer", async () => {
    const [kept, sent] = [await makeProduct({ stock: 5 }), await makeProduct({ stock: 5 })];
    const { orderId } = (await checkout([{ productId: kept.productId, quantity: 1 }, { productId: sent.productId, quantity: 2 }], { email: "customer@test.lk" }, customer)).body.order;
    for (const status of ["confirmed", "processing", "shipped", "delivered"]) await as("put", `/api/orders/${orderId}`, admin).send({ status });
    const request = (items) => as("post", `/api/orders/${orderId}/return`, customer).send({ reason: "One does not work", category: "defective", items });
    for (const items of [[], [{ productId: sent.productId, quantity: 3 }], [{ productId: "other", quantity: 1 }], [{ productId: sent.productId, quantity: 1 }, { productId: sent.productId, quantity: 1 }]]) assert.equal((await request(items)).status, 400);
    assert.equal((await request([{ productId: sent.productId, quantity: 1 }])).status, 200);
    const { number, items } = await Ticket.findOne({ orderId });
    assert.deepEqual([items.length, items[0].name, items[0].quantity], [1, sent.name, 1]);
    assert.equal((await claim(number, "approved")).status, 200);
    assert.equal((await claim(number, "received", { restock: true })).status, 200);
    assert.deepEqual([await stockOf(kept), await stockOf(sent), (await Order.findOne({ orderId })).status], [4, 4, "delivered"]);
  });

  test("a replacement leaves stock, is registered to the order and keeps the old warranty", async () => {
    const product = await makeProduct({ stock: 3, trackSerials: true, warranty: { months: 12, type: "store" } });
    const until = new Date("2099-01-01");
    await SerialNumber.create([{ serial: "OLD-UNIT", productId: product.productId, productName: product.name, status: "sold", warrantyUntil: until }, { serial: "NEW-UNIT", productId: product.productId, productName: product.name }, { serial: "SOLD-UNIT", productId: product.productId, productName: product.name, status: "sold" }]);
    const { number } = (await ask({ type: "warranty", serial: "OLD-UNIT", reason: "defective", message: "It no longer turns on." })).body;
    for (const stage of ["approved", "received"]) assert.equal((await claim(number, stage)).status, 200);
    const replace = (replacement) => claim(number, "done", { resolution: "replaced", replacement });
    assert.equal((await claim(number, "done", { resolution: "replaced", replacement: { serial: "NEW-UNIT" } }, support)).status, 403);
    assert.equal((await replace({})).status, 400, "a serial number is needed");
    assert.equal((await replace({ serial: "SOLD-UNIT" })).status, 409);
    assert.equal(await stockOf(product), 3);
    const done = await replace({ serial: "new-unit" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.claim.replacement.serial, "NEW-UNIT");
    const units = Object.fromEntries((await SerialNumber.find({ productId: product.productId })).map((unit) => [unit.serial, unit]));
    assert.deepEqual([units["OLD-UNIT"].status, units["NEW-UNIT"].status, units["NEW-UNIT"].warrantyUntil.getTime(), await stockOf(product)], ["faulty", "sold", until.getTime(), 2]);
  });

  test("saved answers are read by support and changed by managers", async () => {
    const replies = [{ title: "Reset", body: "Hold the button.\nWait." }];
    const save = (session, body) => as("put", "/api/support/replies", session).send(body);
    assert.equal((await save(support, { replies })).status, 403);
    assert.equal((await save(admin, { replies: [{ title: "", body: "x" }] })).status, 400);
    assert.equal((await save(admin, { replies })).status, 200);
    assert.deepEqual((await as("get", "/api/support/replies", support)).body, replies);
    assert.equal((await as("get", "/api/support/replies", customer)).status, 403);
  });

  test("deleting an account removes its tickets and files", async () => {
    const leaving = await register("leaving@test.lk");
    const { number } = (await ask({ name: "Leaving" }, leaving)).body;
    assert.equal((await upload(`/api/support/tickets/${number}/files`, PNG, leaving)).status, 201);
    assert.equal((await as("post", "/api/users/delete-account", leaving).send({ confirmEmail: "leaving@test.lk" })).status, 200);
    assert.equal(await Ticket.countDocuments({ number }), 0);
    assert.equal(await mongoose.connection.db.collection("ticketFiles.files").countDocuments({ "metadata.ticket": number }), 0);
  });
});
