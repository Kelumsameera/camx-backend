// Shows, and only with --apply creates, the collections and indexes the code needs. It never drops or changes data.
//   npm run db:migrate -- --env production                          plan only
//   npm run db:migrate -- --env production --apply --confirm <db>   create missing indexes
import { parseArgs } from "node:util";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { connectionOptions, resolveDatabase } from "../config/database.js";
import { duplicatesFor, pendingIndexes } from "../utils/indexes.js";

dotenv.config({ quiet: true });
const { values } = parseArgs({ options: { env: { type: "string" }, apply: { type: "boolean", default: false }, confirm: { type: "string" } } });

try {
  if (!values.env) throw new Error("Say which database to use: --env development, test, staging or production.");
  const target = resolveDatabase(process.env, values.env);
  await mongoose.connect(target.uri, { ...connectionOptions(target), autoIndex: false, autoCreate: false });
  const database = mongoose.connection.name;
  console.log(`Environment: ${values.env}   Database: ${database}`);
  const pending = await pendingIndexes();
  if (!pending.length) console.log("Every declared index exists. Nothing to do.");
  let blocked = 0;
  for (const item of pending) {
    const duplicates = await duplicatesFor(item);
    blocked += duplicates.length ? 1 : 0;
    console.log(`${duplicates.length ? "BLOCKED" : "missing"}  ${item.collection}  ${JSON.stringify(item.key)}  ${JSON.stringify(item.options)}${duplicates.length ? `  (${duplicates.length}+ duplicate values must be resolved first)` : ""}`);
  }
  if (values.apply && pending.length) {
    if (values.confirm !== database) throw new Error(`Add --confirm ${database} to change this database. Take a backup first.`);
    if (blocked) throw new Error("Nothing was changed: resolve the duplicates first.");
    for (const { model, key, options, collection } of pending) { await model.collection.createIndex(key, options); console.log(`created  ${collection}  ${JSON.stringify(key)}`); }
  } else if (pending.length) console.log("Plan only. Nothing was changed.");
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { await mongoose.disconnect(); }
