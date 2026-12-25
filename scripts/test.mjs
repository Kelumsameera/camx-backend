// Refuses to run without a safe test database, then gives every test file a database of its own.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import dotenv from "dotenv";
import { MongoClient } from "mongodb";
import { resolveDatabase } from "../config/database.js";

const local = {};
dotenv.config({ quiet: true, processEnv: local });
const env = { ...process.env, NODE_ENV: "test", APP_ENV: "test", TEST_MONGO_URI: process.env.TEST_MONGO_URI || local.TEST_MONGO_URI || "" };
try {
  const { uri } = resolveDatabase(env, "test");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    const hello = await client.db("admin").command({ hello: 1 });
    if (!hello.setName) throw new Error("The test database must be a replica set: checkout uses transactions. Run `npm run db:local`.");
  } finally { await client.close(); }
} catch (error) {
  console.error(`Tests were not run: ${error.message}`);
  process.exit(1);
}
const wanted = process.argv.slice(2);
const files = readdirSync("tests").filter((file) => file.endsWith(".test.js") && (!wanted.length || wanted.some((name) => file.includes(name)))).map((file) => `tests/${file}`);
process.exit(spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit", env }).status ?? 1);
