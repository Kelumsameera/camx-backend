import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { connectionOptions, resolveDatabase } from "../config/database.js";
import { validateServerConfig } from "../utils/serverConfig.js";

const PRODUCTION = "mongodb+srv://user:secret@cluster0.example.mongodb.net/camxlk";
const run = (script, args, env) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DEV_MONGO_URI: "", TEST_MONGO_URI: "", ...env } });

describe("database isolation", () => {
  test("development ignores the production address", () => {
    const target = resolveDatabase({ MONGO_URI: PRODUCTION });
    assert.equal(target.database, "camx_dev");
    assert.doesNotMatch(target.uri, /example\.mongodb\.net/);
  });

  test("development and test refuse remote hosts and wrong database names", () => {
    for (const [name, variable] of [["development", "DEV_MONGO_URI"], ["test", "TEST_MONGO_URI"]]) {
      const suffix = name === "test" ? "test" : "dev";
      for (const uri of [PRODUCTION, `mongodb+srv://u:p@cluster0.example.mongodb.net/camx_${suffix}`, `mongodb://db.example.com/camx_${suffix}`, `mongodb://127.0.0.1,db.example.com/camx_${suffix}`, `mongodb://localhost@db.example.com/camx_${suffix}`, "mongodb://127.0.0.1/camxlk", "mongodb://127.0.0.1", "nonsense"]) {
        assert.throws(() => resolveDatabase({ APP_ENV: name, [variable]: uri }), (error) => !error.message.includes("secret"), `${name}: ${uri}`);
      }
      assert.equal(resolveDatabase({ APP_ENV: name, [variable]: `mongodb://127.0.0.1:27018/camx_${suffix}` }).name, name);
    }
  });

  test("a missing address fails instead of falling back", () => {
    assert.throws(() => resolveDatabase({ APP_ENV: "test", MONGO_URI: PRODUCTION }), /TEST_MONGO_URI is required/);
    assert.throws(() => resolveDatabase({ APP_ENV: "staging", MONGO_URI: PRODUCTION }), /STAGING_MONGO_URI is required/);
    assert.throws(() => resolveDatabase({ NODE_ENV: "production" }), /MONGO_URI is required/);
    assert.throws(() => resolveDatabase({ APP_ENV: "prod" }), /Unknown APP_ENV/);
    assert.throws(() => resolveDatabase({ APP_ENV: "development", NODE_ENV: "production" }), /cannot be combined/);
  });

  test("staging cannot be production, and production cannot be a test database", () => {
    assert.throws(() => resolveDatabase({ APP_ENV: "staging", MONGO_URI: "mongodb+srv://a:b@c.example.net/camx_staging", STAGING_MONGO_URI: "mongodb+srv://x:y@c.example.net/camx_staging" }), /is the production database/);
    assert.throws(() => resolveDatabase({ NODE_ENV: "production", MONGO_URI: "mongodb://127.0.0.1/camx_test" }), /non-production/);
    assert.equal(resolveDatabase({ NODE_ENV: "production", MONGO_URI: PRODUCTION }).database, "camxlk");
  });

  test("shared databases never build indexes on their own", () => {
    assert.deepEqual([connectionOptions({ local: false }).autoIndex, connectionOptions({ local: false }).autoCreate], [false, false]);
    assert.equal(connectionOptions({ local: true }).autoIndex, true);
  });

  test("deployments need production mode, a strong secret and explicit origins", () => {
    const good = { APP_ENV: "staging", NODE_ENV: "production", SECRET_KEY: "x".repeat(32), CORS_ALLOWED_ORIGINS: "https://staging.example.com" };
    assert.equal(validateServerConfig(good), 5000);
    for (const change of [{ NODE_ENV: "development" }, { SECRET_KEY: "short" }, { CORS_ALLOWED_ORIGINS: "*" }]) assert.throws(() => validateServerConfig({ ...good, ...change }));
  });

  test("the commands themselves stop on an unsafe address", () => {
    const tests = run("scripts/test.mjs", [], { TEST_MONGO_URI: PRODUCTION });
    assert.equal(tests.status, 1);
    assert.match(tests.stderr, /Tests were not run/);
    assert.doesNotMatch(tests.stderr, /secret/);
    assert.equal(run("scripts/seed.mjs", [], { DEV_MONGO_URI: PRODUCTION }).status, 1);
    assert.match(run("scripts/seed.mjs", [], { APP_ENV: "production" }).stderr, /development environment only/);
    assert.match(run("scripts/migrate.mjs", [], {}).stderr, /Say which database/);
  });
});
