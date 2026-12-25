// Registers every model, so scripts that work on the whole database cannot miss one.
import { readdirSync } from "node:fs";

for (const file of readdirSync(new URL(".", import.meta.url))) if (file.endsWith(".js") && file !== "index.js") await import(`./${file}`);
