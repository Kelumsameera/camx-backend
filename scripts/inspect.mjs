// Read-only report of collections, document counts and indexes. Issues only list, count and index-stat commands.
//   npm run db:inspect -- --env production
import { parseArgs } from "node:util";
import dotenv from "dotenv";
import { MongoClient } from "mongodb";
import { resolveDatabase } from "../config/database.js";

dotenv.config({ quiet: true });
const { values } = parseArgs({ options: { env: { type: "string" } } });
let client;
try {
  if (!values.env) throw new Error("Say which database to read: --env development, test, staging or production.");
  client = new MongoClient(resolveDatabase(process.env, values.env).uri, { serverSelectionTimeoutMS: 10000, readPreference: "secondaryPreferred", retryWrites: false });
  await client.connect();
  const db = client.db();
  console.log(`Database: ${db.databaseName}`);
  for (const { name, type } of (await db.listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name))) {
    if (type !== "collection" || name.startsWith("system.")) continue;
    const collection = db.collection(name);
    let since = {};
    try { since = Object.fromEntries((await collection.aggregate([{ $indexStats: {} }]).toArray()).map((row) => [row.name, row])); } catch { /* Needs an extra privilege; the report works without it. */ }
    console.log(`\n${name}: ${await collection.estimatedDocumentCount()} documents`);
    for (const index of await collection.indexes()) console.log(`  ${index.name}${index.unique ? " (unique)" : ""}${since[index.name] ? `  used ${since[index.name].accesses.ops}x since ${since[index.name].accesses.since.toISOString().slice(0, 10)}` : ""}`);
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { await client?.close(); }
