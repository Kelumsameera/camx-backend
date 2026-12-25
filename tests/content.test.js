import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { as, closeDatabase, models, openDatabase, register } from "./helpers.js";

let manager; let cashier; let customer;
const page = (extra = {}) => ({ title: "About us", intro: "Hello", updated: "", sections: [{ title: "Who", html: "<p>We are here</p>" }], ...extra });
const save = (key, data, draftVersion, session = manager) => as("put", `/api/content/${key}/draft`, session).send({ data, draftVersion });
const act = (path, draftVersion, body = {}) => as("post", `/api/content/${path}`, manager).send({ draftVersion, ...body });
const shown = async (key, token) => { const call = as("get", `/api/content/${key}`); return (await (token ? call.set("x-preview-token", token) : call)).body.data; };
const hero = (extra = {}) => ({ id: "hero", type: "hero", visible: true, data: { slides: [{ heading: "One", buttons: [{ label: "Shop", href: "/products" }] }] }, ...extra });

describe("Content management", () => {
  before(async () => { await openDatabase(); manager = await register("manager@test.lk", "manager"); cashier = await register("cashier@test.lk", "cashier"); customer = await register("customer@test.lk"); });
  after(closeDatabase);

  test("drafts stay private until published, and preview needs a valid pass", async () => {
    const saved = await save("about", page(), 0);
    assert.equal(saved.status, 200);
    assert.equal(await shown("about"), null);
    assert.equal(await shown("about", "9999999999999.bad"), null);
    const { token } = (await as("post", "/api/content/preview", manager)).body;
    assert.equal((await shown("about", token)).title, "About us");
    assert.equal((await act("about/publish", 1)).status, 200);
    assert.equal((await shown("about")).title, "About us");
    await save("about", page({ title: "Changed" }), 2);
    assert.equal((await shown("about")).title, "About us");
    assert.equal((await shown("about", token)).title, "Changed");
    assert.equal((await as("get", "/api/content", manager)).body.find((entry) => entry.key === "about").hasDraft, true);
    assert.equal((await act("about/discard", 3)).body.draft.title, "About us");
  });

  test("history keeps every version and rolling back publishes the old one", async () => {
    await save("faq", page({ title: "First" }), 0); await act("faq/publish", 1);
    await save("faq", page({ title: "Second" }), 2); await act("faq/publish", 3, { note: "new wording" });
    const back = await act("faq/revisions/1/restore", 4);
    assert.equal(back.status, 200);
    assert.equal((await shown("faq")).title, "First");
    const { revisions } = (await as("get", "/api/content/faq/edit", manager)).body;
    assert.deepEqual(revisions.map((entry) => entry.number), [3, 2, 1]);
    assert.equal((await act("faq/revisions/99/restore", 5)).status, 404);
  });

  test("two editors cannot overwrite each other", async () => {
    const both = await Promise.all([save("refund-policy", page({ title: "A" }), 0), save("refund-policy", page({ title: "B" }), 0)]);
    assert.deepEqual(both.map((result) => result.status).sort(), [200, 409]);
    assert.equal((await save("refund-policy", page(), 0)).status, 409);
    assert.equal((await act("refund-policy/publish", 9)).status, 409);
  });

  test("unsafe HTML, links and unknown fields are removed or refused", async () => {
    const result = await save("privacy-policy", page({ evil: 1, sections: [{ title: "<b>T</b>", html: '<p onclick="x()">ok</p><script>alert(1)</script><a href="javascript:alert(1)">l</a><iframe src="https://x"></iframe><img src=x onerror=alert(1)>' }] }), 0);
    const [section] = result.body.draft.sections;
    assert.equal(section.title, "T");
    assert.ok(!/script|onclick|onerror|iframe/i.test(section.html), section.html);
    assert.equal(result.body.draft.evil, undefined);
    for (const href of ["javascript:alert(1)", "//evil.example", "http://x.lk", "/\\evil"]) assert.equal((await save("home", { sections: [hero({ data: { slides: [{ heading: "x", buttons: [{ label: "x", href }] }] } })] }, 0)).status, 400, href);
    assert.equal((await save("home", { sections: [{ id: "a", type: "script", data: {} }] }, 0)).status, 400);
    assert.equal((await save("constructor", {}, 0)).status, 404);
  });

  test("home sections: order, hidden and scheduled parts", async () => {
    const [past, future] = [new Date(Date.now() - 86400000).toISOString(), new Date(Date.now() + 86400000).toISOString()];
    const text = (id, extra) => ({ id, type: "text", visible: true, data: { title: id, html: "" }, ...extra });
    const sections = [text("b"), hero({ data: { slides: [{ heading: "Now", startsAt: past }, { heading: "Later", startsAt: future }] } }), text("hidden", { visible: false }), text("ended", { endsAt: past }), text("later", { startsAt: future }), text("a", { startsAt: past, endsAt: future })];
    assert.equal((await save("home", { sections: [text("x", { startsAt: future, endsAt: past })] }, 0)).status, 400);
    assert.equal((await save("home", { sections }, 0)).status, 200);
    await act("home/publish", 1);
    const home = await shown("home");
    assert.deepEqual(home.sections.map((section) => section.id), ["b", "hero", "a"]);
    assert.deepEqual(home.sections[1].data.slides.map((slide) => slide.heading), ["Now"]);
    assert.ok(!JSON.stringify(home).includes("Later"));
  });

  test("only staff with the content permission may edit", async () => {
    for (const session of [null, customer, cashier]) {
      const status = session ? 403 : 401;
      assert.equal((await as("get", "/api/content/about/edit", session)).status, status);
      assert.equal((await as("post", "/api/content/preview", session)).status, status);
      assert.equal((await save("about", page(), 0, session)).status, status);
    }
  });

  test("media library refuses unsafe addresses and images still in use", async () => {
    const add = (url) => as("post", "/api/content/media", manager).send({ url, alt: "Shop", width: 10, height: 10 });
    assert.equal((await add("javascript:alert(1)")).status, 400);
    const asset = (await add("https://res.cloudinary.com/x/image/upload/v1/a.jpg")).body;
    await add(asset.url);
    assert.equal(await models.MediaAsset.countDocuments(), 1);
    const version = (await as("get", "/api/content/home/edit", manager)).body.draftVersion;
    await save("home", { sections: [hero({ data: { slides: [{ heading: "x", image: asset.url }] } })] }, version);
    assert.equal((await as("delete", `/api/content/media/${asset._id}`, manager)).status, 400);
    await act("home/discard", version + 1);
    assert.equal((await as("delete", `/api/content/media/${asset._id}`, manager)).status, 200);
  });
});
