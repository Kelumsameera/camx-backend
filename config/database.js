// Each environment reads its own variable, so a production address can never be picked up by accident:
// `npm run dev` ignores MONGO_URI completely, even when it is present in .env.
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1", "mongo"]); // "mongo" is the Docker Compose service name.
export const DEFAULT_DEV_URI = "mongodb://127.0.0.1:27018/camx_dev?replicaSet=rs0";

const ENVIRONMENTS = {
  development: { variable: "DEV_MONGO_URI", local: true, database: /_dev$/ },
  test: { variable: "TEST_MONGO_URI", local: true, database: /_test(_[a-z0-9]+)*$/ },
  staging: { variable: "STAGING_MONGO_URI", local: false, database: /staging/ },
  production: { variable: "MONGO_URI", local: false },
};

export function currentEnvironment(env = process.env) {
  const name = (env.APP_ENV || (env.NODE_ENV === "production" ? "production" : env.NODE_ENV === "test" ? "test" : "development")).trim();
  if (!Object.hasOwn(ENVIRONMENTS, name)) throw new Error(`Unknown APP_ENV "${name}". Use development, test, staging or production.`);
  if (["development", "test"].includes(name) && env.NODE_ENV === "production") throw new Error(`APP_ENV=${name} cannot be combined with NODE_ENV=production.`);
  return name;
}

// Hosts and database name only; credentials never leave this function.
export function describeUri(uri) {
  const match = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)(?:\/([^?]*))?/.exec(uri || "");
  if (!match) return null;
  const hosts = match[1].split(",").map((host) => host.replace(/:\d+$/, "").toLowerCase());
  return { srv: uri.startsWith("mongodb+srv:"), hosts, database: decodeURIComponent(match[2] || "") };
}

const sameDatabase = (a, b) => Boolean(a && b) && (a.database || "test") === (b.database || "test") && a.hosts.some((host) => b.hosts.includes(host));

// Returns { name, uri, database } or throws. The message never contains the address itself.
export function resolveDatabase(env = process.env, name = currentEnvironment(env)) {
  const rules = ENVIRONMENTS[name];
  const uri = env[rules.variable]?.trim() || (name === "development" ? DEFAULT_DEV_URI : "");
  if (!uri) throw new Error(`${rules.variable} is required for the ${name} environment.`);
  const target = describeUri(uri);
  if (!target) throw new Error(`${rules.variable} is not a valid MongoDB address.`);
  if (rules.local && (target.srv || !target.hosts.every((host) => LOCAL_HOSTS.has(host)))) throw new Error(`${rules.variable} must point to a local MongoDB. The ${name} environment never connects to a remote database.`);
  if (rules.database && !rules.database.test(target.database)) throw new Error(`${rules.variable} must name a ${name} database (for example camx_${name === "development" ? "dev" : name}).`);
  if (name === "production" && /_(dev|test)$|staging/.test(target.database)) throw new Error("MONGO_URI names a non-production database.");
  if (name === "staging" && sameDatabase(target, describeUri(env.MONGO_URI))) throw new Error("STAGING_MONGO_URI is the production database.");
  return { name, uri, database: target.database, local: Boolean(rules.local) };
}

// Development and test databases build their indexes themselves. Shared databases change only through `npm run db:migrate`.
export const connectionOptions = ({ local }) => ({ serverSelectionTimeoutMS: 10000, autoIndex: local, autoCreate: local });
