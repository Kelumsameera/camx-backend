import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import axios from "axios";
import { as, checkout, closeDatabase, details, makeProduct, models, openDatabase, register, stockOf } from "./helpers.js";
import { settleWaitingCardOrders } from "../utils/settlement.js";

const { Order, PaymentTransaction, Refund, EmailJob } = models;
const md5 = (value) => crypto.createHash("md5").update(value).digest("hex").toUpperCase();
const notify = (orderId, code, { amount = "1000.00", id = `pay-${orderId}`, secret = "S1", merchant = "M1", currency = "LKR" } = {}) => as("post", "/api/payments/payhere/notify").type("form")
  .send({ merchant_id: merchant, order_id: orderId, payment_id: id, payhere_amount: amount, payhere_currency: currency, status_code: code, method: "TEST", md5sig: md5(`${merchant}${orderId}${amount}${currency}${code}${md5(secret)}`) });
let admin; let manager; let support; let customer;
const buy = async (product, extra = { paymentMethod: "CARD" }, quantity = 1) => (await checkout([{ productId: product.productId, quantity }], extra)).body.order.orderId;
const paidCard = async (product, quantity = 1) => { const id = await buy(product, undefined, quantity); assert.equal((await notify(id, "2", { amount: `${quantity}000.00` })).status, 200); return id; };
const find = (orderId) => Order.findOne({ orderId });
const ask = (orderId, body, session = admin) => as("post", `/api/payments/orders/${orderId}/refunds`, session).send({ method: "bank", reason: "Customer request", ...body });
const act = (refund, action, body = {}, session = admin) => as("post", `/api/payments/refunds/${refund.body.refundId}/${action}`, session).send(body);
const age = (orderId, minutes) => Order.collection.updateOne({ orderId }, { $set: { createdAt: new Date(Date.now() - minutes * 60000) } });

describe("Payments and refunds", () => {
  before(async () => {
    await openDatabase();
    customer = await register("customer@test.lk");
    admin = await register("admin@test.lk", "admin");
    manager = await register("manager@test.lk", "manager");
    support = await register("support@test.lk", "support");
  });
  after(closeDatabase);

  test("a callback must carry the right signature, merchant, order, currency and amount", async () => {
    const product = await makeProduct();
    const orderId = await buy(product);
    const start = await as("post", "/api/payments/payhere/start").send({ orderId, email: details.email });
    assert.equal(start.body.fields.hash, md5(`M1${orderId}1000.00LKR${md5("S1")}`));
    assert.match(start.body.action, /sandbox/);
    assert.equal((await notify(orderId, "2", { secret: "wrong" })).status, 400);
    assert.equal((await notify(orderId, "2", { merchant: "M2" })).status, 400);
    assert.equal((await notify(orderId, "2", { amount: "1.00" })).status, 400);
    assert.equal((await notify(orderId, "2", { currency: "USD" })).status, 400);
    assert.equal((await notify("ORD-none", "2")).status, 404);
    assert.equal((await find(orderId)).paymentStatus, "Pending");
    assert.equal(await PaymentTransaction.countDocuments({ orderId }), 0);
  });

  test("repeated and simultaneous callbacks record one payment and one email", async () => {
    const orderId = await buy(await makeProduct());
    const results = await Promise.all([1, 2, 3, 4].map(() => notify(orderId, "2")));
    assert.ok(results.every((result) => [200, 500].includes(result.status)), "a conflict may only ask PayHere to retry");
    assert.equal((await notify(orderId, "2")).status, 200);
    const order = await find(orderId);
    assert.deepEqual([order.paymentStatus, order.status], ["Paid", "paid"]);
    assert.equal(await PaymentTransaction.countDocuments({ orderId, kind: "payment" }), 1);
    assert.equal(await EmailJob.countDocuments({ reference: orderId, template: "order_paid" }), 1);
    assert.equal((await as("post", "/api/payments/payhere/start").send({ orderId, email: details.email })).status, 409);
  });

  test("messages in the wrong order: a late failure or cancel cannot undo a payment", async () => {
    const product = await makeProduct();
    const orderId = await paidCard(product);
    await notify(orderId, "-2"); await notify(orderId, "-1"); await notify(orderId, "0");
    assert.equal((await find(orderId)).paymentStatus, "Paid");
    assert.equal(await stockOf(product), 9);
    const retried = await buy(product);
    await notify(retried, "-2", { id: "first" });
    assert.equal((await find(retried)).status, "pending", "another card may still be tried");
    await notify(retried, "2", { id: "second" });
    assert.equal((await find(retried)).paymentStatus, "Paid");
  });

  test("a payment after the timeout revives the order, or is flagged when the stock has gone", async () => {
    const product = await makeProduct({ stock: 1 });
    const orderId = await buy(product);
    await age(orderId, 120);
    await settleWaitingCardOrders(60);
    assert.equal((await find(orderId)).status, "cancelled");
    assert.equal(await stockOf(product), 1);
    await notify(orderId, "2");
    assert.deepEqual([(await find(orderId)).status, await stockOf(product)], ["paid", 0]);

    const last = await makeProduct({ stock: 1 });
    const late = await buy(last);
    await notify(late, "-1");
    await buy(last, {});
    await notify(late, "2");
    assert.equal((await find(late)).status, "cancelled");
    assert.equal(await stockOf(last), 0, "never oversold");
    const flagged = await PaymentTransaction.findOne({ orderId: late, status: "unexpected" });
    assert.equal(await EmailJob.countDocuments({ reference: late, template: "payment_attention" }), 1);
    const refund = await ask(late, { transactionId: String(flagged._id) });
    assert.equal(refund.status, 201);
    assert.equal((await ask(late, { transactionId: String(flagged._id) })).status, 409);
    assert.equal((await act(refund, "approve")).status, 200);
    assert.equal((await act(refund, "complete", { reference: "PORTAL-1" })).status, 200);
    assert.equal((await find(late)).status, "cancelled");
  });

  test("a payment PayHere calls pending is not released after an hour", async () => {
    const orderId = await buy(await makeProduct());
    await notify(orderId, "0");
    await age(orderId, 120);
    await settleWaitingCardOrders(60);
    assert.equal((await find(orderId)).status, "pending");
    await age(orderId, 1500);
    await settleWaitingCardOrders(60);
    assert.equal((await find(orderId)).status, "cancelled");
  });

  test("a chargeback is recorded and stops further refunds", async () => {
    const orderId = await paidCard(await makeProduct());
    await notify(orderId, "-3");
    assert.equal((await find(orderId)).paymentStatus, "Chargedback");
    assert.equal((await ask(orderId, { amount: 100 })).status, 409);
  });

  test("partial refunds: never more than was paid, even together; stock only when chosen", async () => {
    const product = await makeProduct();
    const orderId = await paidCard(product, 3);
    assert.equal(await stockOf(product), 7);
    for (const amount of [0, -5, "100", 10.001, 3000.01]) assert.ok([400, 409].includes((await ask(orderId, { amount })).status), String(amount));
    assert.equal((await ask(orderId, { amount: 100, items: [{ productId: product.productId, quantity: 4 }] })).status, 400);
    const raced = await Promise.all([ask(orderId, { amount: 2000 }), ask(orderId, { amount: 2000 })]);
    assert.equal(raced.filter((result) => result.status === 201).length, 1);
    const first = raced.find((result) => result.status === 201);
    assert.equal((await act(first, "reject", { reason: "Wrong amount" })).status, 200);
    const partial = await ask(orderId, { amount: 1000, items: [{ productId: product.productId, quantity: 1, restock: true }] });
    assert.equal((await act(partial, "complete", { reference: "too early" })).status, 409, "approval comes first");
    await act(partial, "approve");
    const done = await Promise.all([act(partial, "complete", { reference: "BANK-9" }), act(partial, "complete", { reference: "BANK-9" })]);
    assert.equal(done.filter((result) => result.status === 200).length, 1);
    let order = await find(orderId);
    assert.deepEqual([order.refundedAmount, order.paymentStatus, await stockOf(product)], [1000, "Paid", 8]);
    const rest = await ask(orderId, { amount: 2000, items: [{ productId: product.productId, quantity: 2, restock: false }] });
    await act(rest, "approve"); await act(rest, "complete", { reference: "BANK-10" });
    order = await find(orderId);
    assert.deepEqual([order.refundedAmount, order.paymentStatus, order.status, await stockOf(product)], [3000, "Refunded", "refunded", 8]);
    assert.equal(await EmailJob.countDocuments({ reference: orderId, template: "order_refunded" }), 2);
    assert.equal(await PaymentTransaction.countDocuments({ orderId, kind: "refund" }), 2);
  });

  test("who may do what", async () => {
    const orderId = await paidCard(await makeProduct());
    assert.equal((await as("get", "/api/payments/transactions")).status, 401);
    assert.equal((await as("get", "/api/payments/transactions", customer)).status, 403);
    assert.equal((await as("get", `/api/payments/orders/${orderId}`, customer)).status, 403);
    assert.equal((await ask(orderId, { amount: 10 }, customer)).status, 403);
    const asked = await ask(orderId, { amount: 10 }, support);
    assert.equal(asked.status, 201);
    assert.equal((await act(asked, "approve", {}, manager)).status, 403);
    process.env.REFUND_TWO_PERSON = "true";
    const own = await ask(orderId, { amount: 10 });
    assert.equal((await act(own, "approve")).status, 403);
    assert.equal((await act(asked, "approve")).status, 200);
    delete process.env.REFUND_TWO_PERSON;
  });

  test("PayHere refunds and lookups (simulated API)", async (t) => {
    const orderId = await paidCard(await makeProduct());
    assert.equal((await ask(orderId, { amount: 400, method: "gateway" })).status, 503, "needs API keys");
    assert.equal((await as("post", `/api/payments/orders/${orderId}/reconcile`, admin)).status, 503);
    Object.assign(process.env, { PAYHERE_APP_ID: "id", PAYHERE_APP_SECRET: "secret" });
    t.after(() => Object.assign(process.env, { PAYHERE_APP_ID: "", PAYHERE_APP_SECRET: "" }));
    t.mock.method(axios, "post", async () => ({ data: { access_token: "t", expires_in: 599 } }));
    let answer; const sent = [];
    t.mock.method(axios, "request", async (config) => { sent.push(config); return answer(config); });

    answer = () => ({ data: { status: 1, msg: "ok", data: 555 } });
    const good = await ask(orderId, { amount: 400, method: "gateway" });
    const approvals = await Promise.all([act(good, "approve"), act(good, "approve")]);
    assert.deepEqual(approvals.map((result) => result.status).sort(), [200, 409]);
    assert.equal(sent.length, 1, "sent to PayHere once");
    assert.match(sent[0].url, /^https:\/\/sandbox\.payhere\.lk\/merchant\/v1\/payment\/refund$/);
    assert.deepEqual(sent[0].data, { payment_id: `pay-${orderId}`, description: "Customer request", amount: "400.00" });
    assert.equal((await find(orderId)).refundedAmount, 400);

    answer = () => ({ data: { status: -1, msg: "Not allowed" } });
    const refused = await ask(orderId, { amount: 100, method: "gateway" });
    assert.equal((await act(refused, "approve")).status, 502);
    assert.equal((await find(orderId)).refundReserved, 400, "a refused refund frees the amount");

    answer = () => { throw Object.assign(new Error("timeout"), { code: "ECONNABORTED" }); };
    const unknown = await ask(orderId, { amount: 100, method: "gateway" });
    assert.equal((await act(unknown, "approve")).status, 202);
    const held = await Refund.findOne({ refundId: unknown.body.refundId });
    assert.equal(held.status, "processing");
    assert.equal((await find(orderId)).refundReserved, 500, "an unknown result keeps the amount held");
    assert.equal((await act(unknown, "approve")).status, 409, "never sent twice");

    const missed = await buy(await makeProduct());
    await age(missed, 120);
    await settleWaitingCardOrders(60);
    assert.equal((await find(missed)).status, "pending", "nothing is released while PayHere cannot be asked");
    answer = () => ({ data: { status: 1, data: [{ payment_id: 77, order_id: missed, amount: 1000, currency: "LKR", status: "RECEIVED", payment_method: { method: "VISA" } }] } });
    assert.equal((await as("post", `/api/payments/orders/${missed}/reconcile`, admin)).status, 200);
    assert.equal((await find(missed)).paymentStatus, "Paid");
  });
});
