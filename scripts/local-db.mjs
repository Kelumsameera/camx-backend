// Starts a private MongoDB replica set for development and tests, without Docker.
// Usage: npm run db:local   (Ctrl+C stops it; data stays in ~/.camx-local-db)
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { MongoClient } from "mongodb";

const port = Number(process.env.LOCAL_DB_PORT) || 27018;
const data = process.env.LOCAL_DB_PATH || path.join(homedir(), ".camx-local-db");

function findMongod() {
  if (process.env.MONGOD_PATH) return process.env.MONGOD_PATH;
  const root = "C:/Program Files/MongoDB/Server";
  if (process.platform === "win32" && existsSync(root)) for (const version of readdirSync(root).sort((a, b) => Number(b) - Number(a))) if (existsSync(`${root}/${version}/bin/mongod.exe`)) return `${root}/${version}/bin/mongod.exe`;
  return "mongod";
}

mkdirSync(data, { recursive: true });
const server = spawn(findMongod(), ["--dbpath", data, "--port", String(port), "--bind_ip", "127.0.0.1", "--replSet", "rs0", "--quiet", "--logpath", path.join(data, "mongod.log"), "--logappend"], { stdio: "inherit" });
server.on("error", () => { console.error("mongod was not found. Install MongoDB, set MONGOD_PATH, or use `docker compose up -d`."); process.exit(1); });
server.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.kill());

const client = new MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`, { serverSelectionTimeoutMS: 30000 });
await client.connect();
const admin = client.db("admin");
try { await admin.command({ replSetGetStatus: 1 }); }
catch (error) {
  if (error.codeName !== "NotYetInitialized") throw error;
  await admin.command({ replSetInitiate: { _id: "rs0", members: [{ _id: 0, host: `127.0.0.1:${port}` }] } });
}
while (!(await admin.command({ hello: 1 })).isWritablePrimary) await new Promise((resolve) => { setTimeout(resolve, 200); });
await client.close();
console.log(`Local MongoDB is ready on 127.0.0.1:${port} (data: ${data}).`);
