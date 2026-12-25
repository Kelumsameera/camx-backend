import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import mongoose from "mongoose";
import { as, checkout, closeDatabase, makeProduct, models, openDatabase, register } from "./helpers.js";
import { captured, mailMode } from "../utils/mailTransport.js";
import { MAX_ATTEMPTS, processEmails, queueEmail } from "../utils/emailQueue.js";
import { alertAddress, returnWindowDays } from "../utils/storeSettings.js";
import { renderEmail } from "../emails/render.js";
import { TEMPLATES } from "../emails/templates.js";

const { EmailJob, Order } = models;
const welcome = (to, extra = {}) => queueEmail({ to, template: "welcome", data: { name: "Nimal", url: "https://store.test/account" }, ...extra });
const later = (minutes) => () => new Date(Date.now() + minutes * 60000);

describe("email queue", () => {
  before(openDatabase);
  after(closeDatabase);
  beforeEach(async () => { captured.length = 0; captured.fail = ""; await EmailJob.deleteMany({}); });

  test("only production can use a real mail account", () => {
    const gmail = { EMAIL: "shop@example.com", GMAIL_APP_PASSWORD: "x" };
    assert.equal(mailMode({ NODE_ENV: "development", ...gmail }), "file");
    assert.equal(mailMode({ NODE_ENV: "development", SMTP_HOST: "smtp.example.com", ...gmail }), "refused");
    assert.equal(mailMode({ NODE_ENV: "test", SMTP_HOST: "smtp.example.com", ...gmail }), "memory");
    assert.equal(mailMode({ APP_ENV: "staging", NODE_ENV: "production", ...gmail }), "off");
    assert.equal(mailMode({ NODE_ENV: "production", ...gmail }), "gmail");
  });

  test("delivers once, records it and removes the content", async () => {
    await welcome("one@test.lk", { dedupeKey: "w1" });
    assert.equal(await welcome("one@test.lk", { dedupeKey: "w1" }), false);
    await Promise.all([processEmails(), processEmails(), processEmails()]);
    assert.equal(captured.length, 1);
    const job = await EmailJob.findOne().select("+payload");
    assert.deepEqual([job.status, job.payload, job.attempts, job.subject], ["sent", null, 1, "Welcome to CAMX.lk"]);
  });

  test("one-time codes are encrypted while they wait", async () => {
    await queueEmail({ to: "c@test.lk", template: "verify_email", data: { code: "918273", minutes: 10 } });
    assert.ok(!JSON.stringify(await mongoose.connection.collection("emailjobs").find().toArray()).includes("918273"));
  });

  test("retries later and later, gives up, and can be sent again by hand", async () => {
    captured.fail = "Mailbox unavailable";
    await welcome("retry@test.lk");
    await processEmails();
    let job = await EmailJob.findOne();
    assert.deepEqual([job.status, job.attempts, job.lastError], ["pending", 1, "Mailbox unavailable"]);
    await processEmails();
    assert.equal((await EmailJob.findOne()).attempts, 1, "not before its time");
    const waits = [job.nextAttemptAt - Date.now()];
    for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt += 1) { await processEmails(1, later(600)); job = await EmailJob.findOne(); waits.push(job.nextAttemptAt - Date.now()); }
    assert.ok(waits.slice(1, 5).every((wait, index) => wait > waits[index]));
    assert.equal(job.status, "failed");
    const admin = await register("mail-admin@test.lk", "admin");
    captured.fail = "";
    assert.equal((await as("post", `/api/emails/${job._id}/retry`, admin)).status, 200);
    await processEmails();
    assert.equal(captured.filter((mail) => mail.to === "retry@test.lk").length, 1);
    assert.equal((await as("post", `/api/emails/${job._id}/retry`, admin)).status, 409);
  });

  test("a stopped worker's message is picked up by the next one", async () => {
    await welcome("crash@test.lk");
    // A real separate process claims the message, then dies before sending it.
    const script = `import mongoose from "mongoose"; import EmailJob from "./models/EmailJob.js"; await mongoose.connect(process.argv[1]); await EmailJob.findOneAndUpdate({ status: "pending" }, { $set: { status: "sending", lockedUntil: new Date(Date.now() + 120000) }, $inc: { attempts: 1 } }); console.log("claimed"); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, mongoose.connection.client.s.url.replace(/\/[^/?]*(\?|$)/, `/${mongoose.connection.name}$1`)], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((resolve) => { child.stdout.once("data", resolve); });
    const gone = new Promise((resolve) => { child.once("exit", resolve); });
    child.kill("SIGKILL");
    await gone;
    await processEmails();
    assert.equal(captured.length, 0, "the claim still holds");
    await processEmails(10, later(3));
    assert.equal(captured.length, 1);
    assert.equal((await EmailJob.findOne()).status, "sent");
  });

  test("an outdated message is dropped", async () => {
    await welcome("old@test.lk");
    await EmailJob.updateOne({}, { validUntil: new Date(Date.now() - 1000) });
    await processEmails();
    assert.deepEqual([captured.length, (await EmailJob.findOne()).status], [0, "expired"]);
  });

  test("an order and its email are saved together, once per status", async () => {
    const product = await makeProduct();
    const body = [{ productId: product.productId, quantity: 1 }];
    const made = await checkout(body, { key: "same-key-1", session: "guest-session-000001" });
    await checkout(body, { key: "same-key-1", session: "guest-session-000001" });
    const { orderId } = made.body.order;
    await processEmails();
    assert.equal(captured.length, 1);
    assert.ok(captured[0].html.includes(orderId) && captured[0].text.includes("Total: LKR 1,000.00"));
    assert.equal((await checkout([{ productId: product.productId, quantity: 999 }])).status, 400);
    assert.equal(await EmailJob.countDocuments(), 1, "a failed checkout announces nothing");
    const admin = await register("mail-admin2@test.lk", "admin");
    await as("put", `/api/orders/${orderId}`, admin).send({ status: "cancelled" });
    assert.equal(await EmailJob.countDocuments({ template: "order_cancelled", reference: orderId }), 1);
    assert.equal((await Order.findOne({ orderId })).status, "cancelled");
  });

  test("wording is editable, escaped and cannot switch off security messages", async () => {
    const admin = await register("mail-admin3@test.lk", "admin");
    const wording = { subject: "Hi {{name}}", heading: "Hello {{name}}", body: "Line <b>one</b>\n\nLine two" };
    assert.equal((await as("put", "/api/emails/templates/welcome", admin).send({ ...wording, body: "{{password}}" })).status, 400);
    assert.equal((await as("put", "/api/emails/templates/password_reset", admin).send({ subject: "S", heading: "H", body: "B", enabled: false })).status, 400);
    assert.equal((await as("put", "/api/emails/templates/welcome", admin).send(wording)).status, 200);
    await queueEmail({ to: "x@test.lk", template: "welcome", data: { name: "<img src=x>" } });
    await processEmails();
    const mail = captured.find((item) => item.to === "x@test.lk");
    assert.ok(mail.html.includes("Hello &lt;img src=x&gt;") && mail.html.includes("&lt;b&gt;one") && !mail.html.includes("<img"));
    await as("put", "/api/emails/templates/welcome", admin).send({ ...wording, enabled: false });
    assert.equal(await welcome("off@test.lk"), null);
    assert.equal((await as("get", "/api/emails", await register("plain@test.lk"))).status, 403);
  });

  test("a real mail server receives the message, and a refused sign-in is reported", async () => {
    // Speaks just enough SMTP for nodemailer; it listens on this machine only.
    const received = [];
    const server = net.createServer((socket) => {
      let data = null;
      socket.write("220 test ESMTP\r\n");
      createInterface(socket).on("line", (line) => {
        if (data) { if (line === ".") { received.push(data.join("\n")); data = null; socket.write("250 queued\r\n"); } else data.push(line); return; }
        if (/^EHLO/i.test(line)) socket.write("250-test\r\n250 AUTH PLAIN\r\n");
        else if (/^AUTH PLAIN/i.test(line)) socket.write(Buffer.from(line.split(" ")[2], "base64").toString().endsWith("right") ? "235 ok\r\n" : "535 bad credentials\r\n");
        else if (/^DATA/i.test(line)) { data = []; socket.write("354 go\r\n"); }
        else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      });
      socket.on("error", () => null);
    });
    await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const run = async (password) => {
      const script = 'import { checkTransport, deliver } from "./utils/mailTransport.js"; const check = await checkTransport(); if (check.ok) await deliver({ id: "abc", to: "someone@test.lk", subject: "Hello", html: "<p>Hi there</p>", text: "Hi there" }); console.log(JSON.stringify(check));';
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, NODE_ENV: "development", APP_ENV: "development", SMTP_HOST: "127.0.0.1", SMTP_PORT: String(server.address().port), SMTP_USER: "shop", SMTP_PASSWORD: password, MAIL_FROM: "shop@test.lk" }, stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (part) => { out += part; });
      await new Promise((resolve) => { child.once("close", resolve); });
      return JSON.parse(out);
    };
    try {
      const [good, bad] = [await run("right"), await run("wrong")];
      assert.equal(good.ok, true, JSON.stringify(good));
      assert.equal(received.length, 1);
      assert.match(received[0], /To: someone@test\.lk[\s\S]*Message-ID: <abc@camx\.lk>[\s\S]*Hi there/);
      assert.equal(bad.ok, false);
      assert.match(bad.message, /535/);
      assert.ok(!bad.message.includes("wrong"));
    } finally { server.close(); }
  });

  test("alerts go to the address saved in the settings, and only administrators change it", async () => {
    const admin = await register("mail-admin4@test.lk", "admin");
    const manager = await register("mail-manager@test.lk", "manager");
    const body = { legalName: "Sample Ltd", registrationNumber: "PV 1", taxNumber: "", invoiceNote: "Line 1\nLine 2", alertEmail: "owner@test.lk", returnDays: 14 };
    const save = (session, data) => as("put", "/api/settings/business", session).send(data);
    assert.equal((await save(manager, body)).status, 403);
    assert.equal((await save(admin, { ...body, alertEmail: "nonsense" })).status, 400);
    assert.equal((await save(admin, { ...body, returnDays: -1 })).status, 400);
    assert.equal((await save(admin, body)).status, 200);
    assert.deepEqual([alertAddress(), returnWindowDays()], ["owner@test.lk", 14]);
    const seen = (await as("get", "/api/settings/business", manager)).body;
    assert.deepEqual([seen.legalName, seen.alertEmail], ["Sample Ltd", undefined]);
    const open = (await as("get", "/api/settings")).body;
    assert.ok(!JSON.stringify(open).includes("owner@test.lk") && !JSON.stringify(open).includes("Sample Ltd"));
    assert.equal((await save(admin, { ...body, alertEmail: "" })).status, 200);
    assert.equal(alertAddress(), "alerts@test.lk", "back to the server's own setting");
  });

  test("every template renders", () => {
    for (const key of Object.keys(TEMPLATES)) {
      const mail = renderEmail(key, { name: "N", code: "123456", url: "https://store.test/x", orderId: "O", order: { orderId: "O", items: [{ name: "P", quantity: 1, unitPrice: 5 }], subtotal: 5, total: 5 } });
      assert.ok(mail.subject && mail.text && !/\{\{|undefined/.test(mail.html + mail.text + mail.subject), key);
    }
  });
});
