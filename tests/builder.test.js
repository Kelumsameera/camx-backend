import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { as, closeDatabase, makeProduct, models, openDatabase, register } from "./helpers.js";
import { checkBuild } from "../utils/pcRules.js";

// Invented parts with invented numbers: only the rules are tested here.
const part = (name, specs) => ({ product: { name, attributes: Object.entries(specs).map(([key, value]) => ({ name: key, value })) }, quantity: 1 });
const good = () => ({
  cpu: [part("CPU", { Socket: "X100", "Memory type": "DDR5, DDR4", "TDP (W)": "65 W" })],
  motherboard: [part("Board", { socket: "x100", "Form factor": "Micro-ATX", "Memory type": "DDR5", "Memory slots": "2", "Max memory (GB)": "64", "M.2 slots": "1" })],
  memory: [part("RAM", { "Memory type": "DDR5", Modules: "2", "Capacity (GB)": "32" })],
  graphics: [part("GPU", { "Length (mm)": "300", "Power (W)": "200", "Recommended PSU (W)": "600" })],
  storage: [part("SSD", { Interface: "M.2 NVMe" })],
  psu: [part("PSU", { Wattage: "650W" })],
  case: [part("Case", { "Supported form factors": "ATX, Micro ATX / Mini-ITX", "Max graphics length (mm)": "320", "Max cooler height (mm)": "160" })],
  cooler: [part("Cooler", { "Supported sockets": "X90, X100", "Height (mm)": "155" })],
});
const set = (parts, slot, name, value) => { const rows = parts[slot][0].product.attributes; const row = rows.find((entry) => entry.name === name); if (value === null) rows.splice(rows.indexOf(row), 1); else row.value = value; return parts; };
const status = (parts, id) => checkBuild(parts).find((check) => check.id === id)?.status;

describe("PC builder", () => {
  let admin; let shopper;
  before(async () => { await openDatabase(); admin = await register("admin@test.lk", "admin"); shopper = await register("shopper@test.lk"); });
  after(closeDatabase);

  test("matching parts pass every check", () => {
    const checks = checkBuild(good());
    assert.ok(checks.length >= 10);
    assert.deepEqual(checks.filter((check) => check.status !== "ok"), []);
  });
  test("each conflict is found", () => {
    for (const [slot, name, value, id] of [["cpu", "Socket", "X200", "socket"], ["memory", "Memory type", "DDR3", "memory-type-0"], ["memory", "Memory type", "DDR3", "memory-cpu-0"], ["memory", "Modules", "4", "memory-slots"], ["memory", "Capacity (GB)", "128", "memory-size"], ["motherboard", "M.2 slots", "0", "m2"], ["motherboard", "Form factor", "E-ATX", "form-factor"], ["graphics", "Length (mm)", "330", "card-length"], ["cooler", "Supported sockets", "X90", "cooler-socket"], ["cooler", "Height (mm)", "165", "cooler-height"], ["psu", "Wattage", "500", "power"]]) assert.equal(status(set(good(), slot, name, value), id), "problem", id);
  });
  test("a missing specification is unknown, never assumed to fit", () => {
    for (const [slot, name, id] of [["cpu", "Socket", "socket"], ["motherboard", "Memory slots", "memory-slots"], ["memory", "Modules", "memory-slots"], ["storage", "Interface", "m2"], ["case", "Supported form factors", "form-factor"], ["psu", "Wattage", "power"]]) assert.equal(status(set(good(), slot, name, null), id), "unknown", id);
    assert.equal(status(set(good(), "psu", "Wattage", "strong"), "power"), "unknown");
    const parts = set(good(), "graphics", "Recommended PSU (W)", null);
    assert.equal(status(parts, "power"), "ok");
    assert.equal(status(set(parts, "graphics", "Power (W)", null), "power"), "unknown");
  });

  test("it stays closed until staff set it up, and answers with server prices", async () => {
    const [cpus, boards] = await models.Category.create([{ name: "Processors", slug: "processors" }, { name: "Boards", slug: "boards" }]);
    const child = await models.Category.create({ name: "Desktop", slug: "desktop", parent: cpus._id, level: 1 });
    const cpu = await makeProduct({ category: child._id, price: 500, attributes: [{ name: "Socket", value: "X100" }] });
    const board = await makeProduct({ category: boards._id, price: 300, stock: 1, attributes: [{ name: "Socket", value: "X200" }] });
    const other = await makeProduct();
    assert.equal((await as("get", "/api/builder")).status, 404);
    assert.equal((await as("get", "/api/settings")).body.pcBuilder, false);
    const save = (session, body) => as("put", "/api/builder/setup", session).send(body);
    assert.equal((await save(shopper, {})).status, 403);
    assert.equal((await save(admin, { enabled: true, slots: { cpu: [cpus._id] } })).status, 400);
    assert.equal((await save(admin, { enabled: true, slots: { cpu: [cpus._id], motherboard: [boards._id] } })).status, 200);
    assert.deepEqual((await as("get", "/api/builder")).body.slots.map((slot) => slot.name), ["cpu", "motherboard"]);
    assert.deepEqual((await as("get", "/api/builder/parts/cpu")).body.map((product) => product.productId), [cpu.productId]);
    const setup = (await as("get", "/api/builder/setup", admin)).body.slots.find((slot) => slot.name === "cpu");
    assert.deepEqual(setup.incomplete[0].missing, ["Memory type", "TDP (W)"]);
    const check = (parts) => as("post", "/api/builder/check").send({ parts });
    const answer = (await check({ cpu: [{ productId: cpu.productId, quantity: 1, price: 1 }], motherboard: [{ productId: board.productId, quantity: 1 }] })).body;
    assert.equal(answer.total, 800);
    assert.deepEqual([answer.compatible, answer.confirmed], [false, false]);
    assert.match(answer.checks[0].message, /X100.*X200/);
    assert.equal((await check({ cpu: [{ productId: other.productId, quantity: 1 }] })).status, 400, "not a processor");
    assert.equal((await check({ motherboard: [{ productId: board.productId, quantity: 2 }] })).status, 409);
  });

  test("uploaded videos must come from Cloudinary", async () => {
    const product = await makeProduct();
    const put = (videos) => as("put", `/api/products/${product.productId}`, admin).send({ videos });
    const url = "https://res.cloudinary.com/demo/video/upload/v1/a_b.mp4";
    assert.equal((await put([url, "https://youtu.be/abcdefghijk"])).status, 200);
    assert.deepEqual((await models.Product.findOne({ productId: product.productId })).videos, [url, "abcdefghijk"]);
    for (const bad of ["https://evil.test/a.mp4", "https://res.cloudinary.com.evil.test/x/video/upload/a.mp4", "https://res.cloudinary.com/demo/raw/upload/a.html"]) assert.equal((await put([bad])).status, 400, bad);
    assert.equal((await as("post", "/api/content/media", admin).send({ url })).body.kind, "video");
    assert.equal((await as("get", "/api/content/media", admin)).body.items.length, 0);
    const [video] = (await as("get", "/api/content/media?kind=video", admin)).body.items;
    assert.equal((await as("delete", `/api/content/media/${video._id}`, admin)).status, 400, "a product shows it");
  });
});
