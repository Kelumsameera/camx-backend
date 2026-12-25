import { currentEnvironment } from "../config/database.js";

export function validateServerConfig(env = process.env) {
  const deployed = ["production", "staging"].includes(currentEnvironment(env));
  if (deployed && env.NODE_ENV !== "production") throw new Error("Set NODE_ENV=production for staging and production deployments");
  for (const key of ["SECRET_KEY"]) if (!env[key]?.trim()) throw new Error(`Required configuration missing: ${key}`);
  if (deployed && (env.SECRET_KEY.length < 32 || env.SECRET_KEY.includes("change_in_production"))) throw new Error("Production SECRET_KEY must be a strong secret of at least 32 characters");
  const port = Number(env.PORT || 5000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT configuration");
  if (env.TRUST_PROXY_HOPS && !/^\d+$/.test(env.TRUST_PROXY_HOPS)) throw new Error("TRUST_PROXY_HOPS must be an explicit nonnegative hop count");
  if (deployed && (!env.CORS_ALLOWED_ORIGINS || env.CORS_ALLOWED_ORIGINS.split(",").some(origin => origin.trim() === "*"))) throw new Error("Production requires explicit CORS_ALLOWED_ORIGINS");
  return port;
}

// What a deployed store needs beyond starting. Used by `npm run check:env` before a release.
export function deploymentProblems(env = process.env) {
  const problems = [];
  try { validateServerConfig(env); } catch (error) { problems.push(error.message); }
  const need = (name, reason, valid = (value) => Boolean(value?.trim())) => { if (!valid(env[name])) problems.push(`${name}: ${reason}`); };
  const https = (value) => /^https:\/\/[^/]+/.test(value || "");
  need("STORE_URL", "the public https address of the shop, used in every email link", https);
  need("STOREFRONT_KEY", "must match the storefront; without it all visitors share one rate limit", (value) => (value || "").length >= 16);
  need("DATA_ENCRYPTION_KEY", "protects two-step sign-in secrets (32 characters or more)", (value) => (value || "").length >= 32);
  need("GOOGLE_CLIENT_ID", "Google sign-in stays hidden without it");
  if (!(env.SMTP_HOST || (env.EMAIL && env.GMAIL_APP_PASSWORD))) problems.push("SMTP_HOST or EMAIL and GMAIL_APP_PASSWORD: no email can be sent, including sign-up codes");
  if (env.MAIL_DISABLED === "true") problems.push("MAIL_DISABLED: email is switched off");
  need("ADMIN_ALERT_EMAIL", "nobody is told about new orders and requests");
  if (env.ADMIN_MFA_REQUIRED === "false") problems.push("ADMIN_MFA_REQUIRED: staff can sign in with a password alone");
  for (const name of ["BANK_NAME", "BANK_ACCOUNT_NAME", "BANK_ACCOUNT_NUMBER", "BANK_BRANCH"]) need(name, "bank transfer stays hidden without it");
  if (env.PAYHERE_ENABLED === "true") for (const name of ["PAYHERE_MERCHANT_ID", "PAYHERE_MERCHANT_SECRET", "PAYHERE_NOTIFY_URL"]) need(name, "card payments cannot work without it");
  if (env.PAYHERE_ENABLED === "true" && env.PAYHERE_SANDBOX !== "false") problems.push("PAYHERE_SANDBOX: card payments use the sandbox, so no real money is collected");
  return problems;
}
