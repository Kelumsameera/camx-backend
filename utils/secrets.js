import crypto from "node:crypto";

const root = () => {
  if (!process.env.SECRET_KEY) throw new Error("SECRET_KEY is not configured");
  return process.env.DATA_ENCRYPTION_KEY || process.env.SECRET_KEY;
};
const keyFor = (purpose) => Buffer.from(crypto.hkdfSync("sha256", root(), "camx", purpose, 32));

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
export const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
export const hmac = (purpose, value) => crypto.createHmac("sha256", process.env.SECRET_KEY).update(`${purpose}:${value}`).digest("hex");

export function safeEqual(a, b) {
  const [left, right] = [Buffer.from(String(a ?? "")), Buffer.from(String(b ?? ""))];
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// AES-256-GCM. The purpose is authenticated, so a value sealed for one use cannot be opened for another.
export function seal(purpose, text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyFor(purpose), iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}
export function unseal(purpose, sealed) {
  const data = Buffer.from(sealed, "base64url");
  const decipher = crypto.createDecipheriv("aes-256-gcm", keyFor(purpose), data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}
