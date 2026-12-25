// Safe structured logger that redacts sensitive information

const SENSITIVE_KEYS = ["password", "token", "secret", "authorization", "jwt", "creditcard", "cardnumber", "cvv", "gmail_app_password", "merchant_secret"];

function sanitizeObject(obj, depth = 0) {
  if (depth > 5 || obj === null || typeof obj !== "object") {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeObject(item, depth + 1));
  }

  const sanitized = {};
  for (const [key, value] of Object.entries(obj)) {
    const lowerKey = key.toLowerCase();
    if (SENSITIVE_KEYS.some((s) => lowerKey.includes(s))) {
      sanitized[key] = "[REDACTED]";
    } else if (typeof value === "object" && value !== null) {
      sanitized[key] = sanitizeObject(value, depth + 1);
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

// Deployed servers write one JSON object per line, which every log service can search. A terminal gets readable text.
function write(level, message, details) {
  const out = { info: console.log, warn: console.warn, security: console.warn, error: console.error }[level];
  const time = new Date().toISOString();
  if (process.env.NODE_ENV === "production") out(JSON.stringify({ time, level, message, ...details }));
  else out(`[${level === "security" ? "SECURITY EVENT" : level.toUpperCase()}] ${time} - ${message}`, details);
}

// Optional error alerts to any service that accepts {"text": "..."}, such as a Slack incoming webhook.
// Only the message is sent, never request data, and repeated errors are held back for ten minutes.
const alerted = new Map();
function alert(message) {
  const url = process.env.ERROR_WEBHOOK_URL;
  const key = message.slice(0, 80);
  if (!url?.startsWith("https://") || Date.now() - (alerted.get(key) || 0) < 600000) return;
  if (alerted.size > 200) alerted.clear();
  alerted.set(key, Date.now());
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `CAMX API (${process.env.APP_ENV || process.env.NODE_ENV}): ${message}` }), signal: AbortSignal.timeout(5000) }).catch(() => {});
}

export const logger = {
  info: (message, meta = {}) => write("info", message, sanitizeObject(meta)),
  warn: (message, meta = {}) => write("warn", message, sanitizeObject(meta)),
  error: (message, error, meta = {}) => { write("error", message, { errorMessage: error?.message || error, meta: sanitizeObject(meta) }); alert(message); },
  security: (event, meta = {}) => write("security", event, sanitizeObject(meta)),
};

export default logger;
