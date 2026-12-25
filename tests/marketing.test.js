import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { as, checkout, closeDatabase, makeProduct, models, openDatabase, register } from "./helpers.js";

describe("Marketing settings and attribution", () => {
  let admin; let manager;
  before(async () => { await openDatabase(); admin = await register("admin@test.lk", "admin"); manager = await register("manager@test.lk", "manager"); });
  after(closeDatabase);

  test("only well-formed identifiers are saved, by administrators", async () => {
    const save = (marketing, who = admin) => as("put", "/api/settings", who).send({ marketing });
    assert.equal((await save({ ga4: "G-ABC12345" }, manager)).status, 403);
    for (const bad of [{ ga4: 'G-1"></script>' }, { metaPixel: "abc" }, { googleAds: "AW-1&x=1" }, { googleVerification: "<meta>" }, { ga4: { $ne: 1 } }]) assert.equal((await save(bad)).status, 400, JSON.stringify(bad));
    assert.equal((await save({ ga4: "G-ABC12345", metaPixel: "123456789012345" })).status, 200);
    assert.equal((await save({ googleAds: "AW-123456789" })).status, 200);
    const { marketing } = (await as("get", "/api/settings")).body;
    assert.deepEqual([marketing.ga4, marketing.metaPixel, marketing.googleAds], ["G-ABC12345", "123456789012345", "AW-123456789"]);
    assert.equal((await save({ ga4: "" })).body.marketing.ga4, "");
  });

  test("the campaign is kept with the order, hidden from the customer, and never blocks a sale", async () => {
    const items = [{ productId: (await makeProduct()).productId, quantity: 1 }];
    const key = crypto.randomUUID(); const session = crypto.randomUUID();
    const first = await checkout(items, { key, session, attribution: { source: "facebook", medium: "cpc", campaign: "Avurudu 2027", term: "<script>", extra: "x" } });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.order.attribution, undefined);
    assert.equal((await checkout(items, { key, session })).status, 200, "a retry without it is still the same order");
    const saved = (await models.Order.findOne({ orderId: first.body.order.orderId })).toObject().attribution;
    assert.deepEqual(saved, { source: "facebook", medium: "cpc", campaign: "Avurudu 2027" });
    assert.equal((await checkout(items, { attribution: "nonsense" })).status, 201);
    const { sources } = (await as("get", "/api/orders/analytics/comprehensive", admin)).body;
    assert.deepEqual(sources.map(({ source, orders }) => [source, orders]), [["facebook", 1]]);
  });
});
