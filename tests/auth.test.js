import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { as, closeDatabase, models, openDatabase, PASSWORD, register, sessionOf, signIn } from "./helpers.js";
import { googleClient } from "../controllers/authController.js";
import { captured } from "../utils/mailTransport.js";
import { processEmails } from "../utils/emailQueue.js";
import { totp } from "../utils/totp.js";

const { User, Session, LoginEvent, Otp } = models;
const login = (email, password = PASSWORD) => as("post", "/api/users/login").send({ email, password });
const profile = (session) => as("get", "/api/users/profile", session);
const step = () => Math.floor(Date.now() / 30000);
const lastMail = async (to) => { await processEmails(); return captured.findLast((mail) => mail.to === to); };
const codeIn = (mail) => /Code: (\d{6})/.exec(mail.text)[1];
async function turnOnMfa(session) {
  const setup = await as("post", "/api/users/mfa/setup", session);
  const enabled = await as("post", "/api/users/mfa/enable", session).send({ code: totp(setup.body.secret, step()) });
  assert.equal(enabled.status, 200);
  return { secret: setup.body.secret, codes: enabled.body.recoveryCodes, session: sessionOf(enabled) };
}

describe("sessions and accounts", () => {
  before(openDatabase);
  after(closeDatabase);

  test("signing in sets an HttpOnly cookie, stores only a hash and returns no token", async () => {
    await register("a@test.lk");
    const response = await login("a@test.lk");
    const cookies = response.headers["set-cookie"];
    const main = cookies.find((cookie) => cookie.startsWith("camx_session="));
    assert.match(main, /HttpOnly/); assert.match(main, /SameSite=Lax/); assert.match(main, /Path=\//);
    assert.ok(!cookies.find((cookie) => cookie.startsWith("XSRF-TOKEN=")).includes("HttpOnly"));
    const secret = main.split(";")[0].split("=")[1];
    assert.ok(!JSON.stringify(response.body).includes(secret));
    assert.equal(response.body.token, undefined);
    assert.ok(!JSON.stringify(await Session.find().lean()).includes(secret));
    assert.equal((await as("get", "/api/users/profile").set("Authorization", `Bearer ${secret}`)).status, 401, "the header is no way in");
  });

  test("production cookies are Secure and host-only", async () => {
    process.env.NODE_ENV = "production";
    try {
      const cookies = (await login("a@test.lk")).headers["set-cookie"];
      const main = cookies.find((cookie) => cookie.startsWith("__Host-camx_session="));
      assert.match(main, /Secure/); assert.doesNotMatch(main, /Domain/i);
    } finally { process.env.NODE_ENV = "test"; }
  });

  test("changes need the CSRF value; reads do not; another session's value is refused", async () => {
    const [mine, theirs] = [await register("csrf@test.lk"), await register("csrf2@test.lk")];
    const body = { firstName: "New", lastName: "Name" };
    assert.equal((await as("put", "/api/users/profile", { ...mine, csrf: "" }).send(body)).status, 403);
    assert.equal((await as("put", "/api/users/profile", { ...mine, csrf: theirs.csrf }).send(body)).status, 403);
    assert.equal((await User.findOne({ email: "csrf@test.lk" })).firstName, "A");
    assert.equal((await profile({ ...mine, csrf: "" })).status, 200);
    assert.equal((await as("put", "/api/users/profile", mine).send(body)).status, 200);
    assert.equal((await as("post", "/api/users/login").set("Origin", "https://evil.example").send({ email: "a@test.lk", password: PASSWORD })).status, 403, "sign-in from another site");
  });

  test("signing out ends the session on the server", async () => {
    const session = await signIn("a@test.lk");
    assert.equal((await as("post", "/api/users/logout", session)).status, 200);
    assert.equal((await profile(session)).status, 401);
  });

  test("sessions end after being idle and at their absolute limit", async () => {
    const [idle, old] = [await signIn("a@test.lk"), await signIn("a@test.lk")];
    const newest = await Session.find().sort({ createdAt: -1, _id: -1 }).limit(2);
    await Session.updateOne({ _id: newest[1]._id }, { lastSeenAt: new Date(Date.now() - newest[1].idleMs - 1000) });
    await Session.updateOne({ _id: newest[0]._id }, { expiresAt: new Date(Date.now() - 1000) });
    assert.equal((await profile(idle)).status, 401);
    assert.equal((await profile(old)).status, 401);
  });

  test("the secret rotates, old copies work briefly, and later reuse ends the session", async () => {
    const session = await register("rotate@test.lk");
    const user = await User.findOne({ email: "rotate@test.lk" });
    await Session.updateOne({ userId: user._id }, { rotatedAt: new Date(Date.now() - 7 * 3600000) });
    const response = await profile(session);
    const next = sessionOf(response, session);
    assert.notEqual(next.jar.camx_session, session.jar.camx_session);
    assert.equal(next.csrf, session.csrf, "open tabs keep working");
    assert.equal((await profile(session)).status, 200, "a request already on its way");
    await Session.updateOne({ userId: user._id }, { previousValidUntil: new Date(Date.now() - 1) });
    assert.equal((await profile(session)).status, 401);
    assert.equal((await profile(next)).status, 401, "a stolen copy costs both sides the session");
  });

  test("devices can be listed and signed out, only by their owner", async () => {
    const first = await register("devices@test.lk");
    const second = await signIn("devices@test.lk");
    const stranger = await register("stranger@test.lk");
    const { body } = await as("get", "/api/users/sessions", second);
    assert.equal(body.sessions.length, 2);
    const target = body.sessions.find((item) => !item.current)._id;
    assert.equal((await as("delete", `/api/users/sessions/${target}`, stranger)).status, 404);
    assert.equal((await as("delete", `/api/users/sessions/${target}`, second)).status, 200);
    assert.equal((await profile(first)).status, 401);
    assert.equal((await profile(second)).status, 200);
    assert.ok(body.history.some((entry) => entry.outcome === "success"));
  });

  test("a password change or a block ends other sessions at once", async () => {
    const other = await register("change@test.lk");
    const mine = await signIn("change@test.lk");
    const changed = await as("put", "/api/users/password", mine).send({ currentPassword: PASSWORD, newPassword: "Next-Password-1" });
    assert.equal((await profile(other)).status, 401);
    assert.equal((await profile(sessionOf(changed))).status, 200);
    const admin = await register("admin-auth@test.lk", "admin");
    assert.equal((await as("put", "/api/users/status/change@test.lk", admin).send({ isBlocked: true })).status, 200);
    assert.equal((await profile(sessionOf(changed))).status, 401);
  });

  test("repeated wrong passwords pause that account, known or not, in the same way", async () => {
    await register("guess@test.lk");
    for (const email of ["guess@test.lk", "unknown@test.lk"]) await LoginEvent.insertMany(Array.from({ length: 20 }, () => ({ email, outcome: "failed" })));
    const [known, unknown] = [await login("guess@test.lk"), await login("unknown@test.lk")];
    assert.deepEqual([known.status, known.body], [unknown.status, unknown.body]);
    assert.equal(known.status, 429);
  });
});

describe("registration by email code", () => {
  before(async () => { await openDatabase(); process.env.REQUIRE_EMAIL_VERIFICATION = "true"; });
  after(async () => { process.env.REQUIRE_EMAIL_VERIFICATION = "false"; await closeDatabase(); });
  const send = (email, password = PASSWORD) => as("post", "/api/users").send({ email, password, firstName: "N", lastName: "U" });

  test("does not reveal existing accounts and tells the owner instead", async () => {
    await User.create({ email: "known@test.lk", firstName: "K", lastName: "N", password: "x" });
    const [fresh, known] = [await send("fresh@test.lk"), await send("known@test.lk")];
    assert.deepEqual([fresh.status, fresh.body], [known.status, known.body]);
    assert.match((await lastMail("known@test.lk")).subject, /already have/);
    assert.match((await lastMail("fresh@test.lk")).text, /Code: \d{6}/);
  });

  test("the account works only after the code, and only with the matching password", async () => {
    assert.equal((await login("fresh@test.lk")).status, 403);
    const code = codeIn(captured.findLast((mail) => mail.to === "fresh@test.lk"));
    assert.equal((await as("post", "/api/users/register/confirm").send({ email: "fresh@test.lk", code, password: "Someone-Elses-1" })).status, 400);
    const done = await as("post", "/api/users/register/confirm").send({ email: "fresh@test.lk", code, password: PASSWORD });
    assert.equal(done.status, 201);
    assert.equal((await profile(sessionOf(done))).body.isEmailVerified, true);
    assert.equal((await as("post", "/api/users/register/confirm").send({ email: "fresh@test.lk", code, password: PASSWORD })).status, 400);
  });

  test("five wrong codes use up the code", async () => {
    await send("five@test.lk");
    const code = codeIn(await lastMail("five@test.lk"));
    const wrong = code === "111111" ? "222222" : "111111";
    for (let i = 0; i < 5; i += 1) assert.equal((await as("post", "/api/users/register/confirm").send({ email: "five@test.lk", code: wrong, password: PASSWORD })).status, 400);
    assert.equal((await as("post", "/api/users/register/confirm").send({ email: "five@test.lk", code, password: PASSWORD })).status, 400);
  });

  test("password reset by email ends sessions and stores no readable code", async () => {
    const session = await signIn("fresh@test.lk");
    await as("post", "/api/users/otp/fresh@test.lk");
    const code = codeIn(await lastMail("fresh@test.lk"));
    assert.ok(!JSON.stringify(await Otp.find().select("+otp").lean()).includes(code));
    assert.equal((await as("post", "/api/users/reset-password").send({ email: "fresh@test.lk", otp: code, newPassword: "Reset-Pass-1" })).status, 200);
    assert.equal((await profile(session)).status, 401);
    assert.equal((await login("fresh@test.lk", "Reset-Pass-1")).status, 200);
    assert.deepEqual((await as("post", "/api/users/otp/nobody@test.lk")).body, (await as("post", "/api/users/otp/fresh@test.lk")).body);
  });
});

describe("two-step verification and staff access", () => {
  before(openDatabase);
  after(closeDatabase);

  test("RFC 6238 reference values", () => {
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    assert.equal(totp(secret, Math.floor(59 / 30)), "287082");
    assert.equal(totp(secret, Math.floor(1111111109 / 30)), "081804");
    assert.equal(totp(secret, Math.floor(2000000000 / 30)), "279037");
  });

  test("a password alone opens nothing, codes work once, recovery codes work once", async () => {
    const { secret, codes } = await turnOnMfa(await register("mfa@test.lk", "admin"));
    const stored = await User.findOne({ email: "mfa@test.lk" }).select("+mfa.secret +mfa.recoveryCodes").lean();
    assert.ok(!JSON.stringify(stored).includes(secret) && !JSON.stringify(stored).includes(codes[0]));
    const start = await login("mfa@test.lk");
    assert.equal(start.body.mfaRequired, true);
    const pending = sessionOf(start);
    assert.equal((await profile(pending)).status, 401);
    assert.equal((await as("get", "/api/users/all", pending)).status, 401);
    const verify = (session, code) => as("post", "/api/users/mfa/verify", session).send({ code });
    assert.equal((await verify(pending, totp(secret, step()))).status, 400, "the code used to turn it on cannot be reused");
    const code = totp(secret, step() + 1);
    const [one, two] = await Promise.all([verify(pending, code), verify(sessionOf(await login("mfa@test.lk")), code)]);
    assert.deepEqual([one.status, two.status].sort(), [200, 400]);
    const viaRecovery = await verify(sessionOf(await login("mfa@test.lk")), codes[0].toLowerCase());
    assert.equal(viaRecovery.status, 200);
    assert.equal((await as("get", "/api/users/all", sessionOf(viaRecovery))).status, 200);
    assert.equal((await verify(sessionOf(await login("mfa@test.lk")), codes[0])).status, 400);
  });

  test("five wrong codes end the attempt", async () => {
    const pending = sessionOf(await login("mfa@test.lk"));
    for (let i = 0; i < 5; i += 1) assert.equal((await as("post", "/api/users/mfa/verify", pending).send({ code: "AAAAA-AAAAA" })).status, 400);
    assert.equal((await as("post", "/api/users/mfa/verify", pending).send({ code: "AAAAA-AAAAA" })).status, 401);
  });

  test("when required, staff without it reach only their account", async () => {
    const admin = await register("nomfa@test.lk", "admin");
    process.env.ADMIN_MFA_REQUIRED = "true";
    try {
      const refused = await as("get", "/api/users/all", admin);
      assert.deepEqual([refused.status, refused.body.code], [403, "MFA_SETUP_REQUIRED"]);
      assert.equal((await as("get", "/api/orders", admin)).body.length, 0, "treated as a customer");
      const { session } = await turnOnMfa(admin);
      assert.equal((await as("get", "/api/users/all", session)).status, 200);
      assert.equal((await as("post", "/api/users/mfa/disable", session)).status, 403);
    } finally { process.env.ADMIN_MFA_REQUIRED = "false"; }
  });

  test("sensitive changes ask for the password again after 15 minutes", async () => {
    const admin = await register("stale@test.lk", "admin");
    await register("target@test.lk");
    const user = await User.findOne({ email: "stale@test.lk" });
    await Session.updateMany({ userId: user._id }, { verifiedAt: new Date(Date.now() - 16 * 60000) });
    const block = () => as("put", "/api/users/status/target@test.lk", admin).send({ isBlocked: true });
    assert.equal((await block()).body.code, "REAUTH_REQUIRED");
    assert.equal((await as("post", "/api/users/reauth", admin).send({ password: "wrong" })).status, 400);
    assert.equal((await as("post", "/api/users/reauth", admin).send({ password: PASSWORD })).status, 200);
    assert.equal((await block()).status, 200);
  });

  test("roles: each reaches only its own area, and only an admin assigns them", async () => {
    const admin = await register("boss@test.lk", "admin");
    const staff = {};
    for (const role of ["manager", "cashier", "support"]) staff[role] = await register(`${role}@test.lk`, role);
    const status = async (role, method, path) => (await as(method, path, staff[role])).status;
    assert.equal(await status("cashier", "get", "/api/orders/analytics/dashboard"), 403);
    assert.equal(await status("cashier", "get", "/api/users/all"), 403);
    assert.equal(await status("support", "get", "/api/contacts/admin/all"), 200);
    assert.equal(await status("support", "post", "/api/products"), 403);
    assert.equal(await status("manager", "get", "/api/orders/analytics/dashboard"), 200);
    assert.equal(await status("manager", "get", "/api/logs/audit"), 403);
    assert.equal((await as("put", "/api/users/role/manager@test.lk", staff.manager).send({ role: "admin" })).status, 403);
    assert.equal((await as("put", "/api/users/role/boss@test.lk", admin).send({ role: "customer" })).status, 400);
    assert.equal((await as("put", "/api/users/role/cashier@test.lk", admin).send({ role: "manager" })).status, 200);
    assert.equal((await profile(staff.cashier)).status, 401, "the old access ends");
  });
});

describe("Google sign-in", () => {
  const key = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const stranger = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  function idToken(claims, signer = key) {
    const now = Math.floor(Date.now() / 1000);
    const body = `${encode({ alg: "RS256", kid: "k1", typ: "JWT" })}.${encode({ iss: "https://accounts.google.com", aud: "camx-client", iat: now - 10, exp: now + 600, email_verified: true, ...claims })}`;
    return `${body}.${crypto.sign("RSA-SHA256", Buffer.from(body), signer.privateKey).toString("base64url")}`;
  }
  async function google(claims, { signer, session, path = "/api/users/google-login" } = {}) {
    const start = await as("get", "/api/users/google/nonce", session);
    const jar = sessionOf(start, session);
    return as("post", path, jar).send({ credential: idToken({ nonce: start.body.nonce, ...claims }, signer) });
  }
  before(async () => {
    await openDatabase();
    // Real verification code, with our own key standing in for Google's published ones.
    googleClient.getFederatedSignonCertsAsync = async () => ({ certs: { k1: key.publicKey.export({ type: "spki", format: "pem" }) }, format: "PEM" });
  });
  after(closeDatabase);

  test("rejects a wrong signature, audience, issuer, expiry, nonce and unverified email", async () => {
    const good = { sub: "g1", email: "new@gmail.com", given_name: "New" };
    const now = Math.floor(Date.now() / 1000);
    for (const [name, claims, options] of [["signature", {}, { signer: stranger }], ["audience", { aud: "another-site" }], ["issuer", { iss: "https://evil.example" }], ["expiry", { iat: now - 90000, exp: now - 86400 }], ["nonce", { nonce: "other" }], ["email", { email_verified: false }]]) assert.equal((await google({ ...good, ...claims }, options)).status, 401, name);
    assert.equal(await User.countDocuments({ email: "new@gmail.com" }), 0);
    assert.equal((await as("post", "/api/users/google-login").send({ credential: "x" })).status, 401);
  });

  test("creates one customer, signs in again later, and ignores any claimed role", async () => {
    const claims = { sub: "g1", email: "New@gmail.com", given_name: "New", family_name: "Person", role: "admin" };
    const first = await google(claims);
    assert.equal(first.status, 200);
    assert.equal(first.body.user.role, "customer");
    assert.equal((await profile(sessionOf(first))).status, 200);
    assert.equal((await google({ ...claims, email: "renamed@gmail.com" })).status, 200, "the Google account decides, not the address");
    assert.equal(await User.countDocuments({ googleId: "g1" }), 1);
    assert.equal((await as("post", "/api/users/reauth", sessionOf(first)).send({ password: "x" })).status, 409);
  });

  test("takes over an unproven registration and ends the squatter's access", async () => {
    const squatter = await register("victim@gmail.com");
    assert.equal((await google({ sub: "g2", email: "victim@gmail.com" })).status, 200);
    assert.equal((await profile(squatter)).status, 401);
    assert.equal((await login("victim@gmail.com")).status, 401);
    assert.equal(await User.countDocuments({ email: "victim@gmail.com" }), 1);
  });

  test("never attaches to staff or to addresses Google does not control", async () => {
    const admin = await register("owner@gmail.com", "admin");
    await register("someone@company.lk");
    assert.equal((await google({ sub: "g3", email: "owner@gmail.com" })).body.code, "LINK_REQUIRED");
    assert.equal((await google({ sub: "g4", email: "someone@company.lk" })).body.code, "LINK_REQUIRED");
    assert.equal((await google({ sub: "g3", email: "owner@gmail.com" }, { session: admin, path: "/api/users/google-link" })).status, 200);
    assert.equal((await google({ sub: "g3", email: "owner@gmail.com" })).status, 200);
    assert.equal((await google({ sub: "g3", email: "owner@gmail.com" }, { session: await register("thief@test.lk"), path: "/api/users/google-link" })).status, 409);
    await turnOnMfa(admin);
    assert.equal((await google({ sub: "g3", email: "owner@gmail.com" })).body.mfaRequired, true, "Google does not skip the second step");
  });

  test("refuses blocked customers", async () => {
    await User.updateOne({ googleId: "g1" }, { isBlocked: true });
    assert.equal((await google({ sub: "g1", email: "new@gmail.com" })).status, 403);
  });
});
