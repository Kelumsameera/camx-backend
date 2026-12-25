export function validateServerConfig(env = process.env) {
  for (const key of ["MONGO_URI", "SECRET_KEY"]) if (!env[key]?.trim()) throw new Error(`Required configuration missing: ${key}`);
  if (env.NODE_ENV === "production" && (env.SECRET_KEY.length < 32 || env.SECRET_KEY.includes("change_in_production"))) throw new Error("Production SECRET_KEY must be a strong secret of at least 32 characters");
  const port = Number(env.PORT || 5000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT configuration");
  if (env.TRUST_PROXY_HOPS && !/^\d+$/.test(env.TRUST_PROXY_HOPS)) throw new Error("TRUST_PROXY_HOPS must be an explicit nonnegative hop count");
  if (env.NODE_ENV === "production" && (!env.CORS_ALLOWED_ORIGINS || env.CORS_ALLOWED_ORIGINS.split(",").some(origin => origin.trim() === "*"))) throw new Error("Production requires explicit CORS_ALLOWED_ORIGINS");
  return port;
}
