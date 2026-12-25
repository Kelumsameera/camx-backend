import crypto from "node:crypto";
import { safeEqual } from "./secrets.js";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP = 30;

export function newTotpSecret() {
  let bits = "";
  for (const byte of crypto.randomBytes(20)) bits += byte.toString(2).padStart(8, "0");
  return bits.match(/.{5}/g).map((five) => ALPHABET[Number.parseInt(five, 2)]).join("");
}
const decode = (secret) => {
  const bits = [...secret].map((char) => ALPHABET.indexOf(char).toString(2).padStart(5, "0")).join("");
  return Buffer.from(bits.match(/.{8}/g).map((byte) => Number.parseInt(byte, 2)));
};
// RFC 6238 with SHA-1, 6 digits and 30 seconds, which every authenticator app supports.
export function totp(secret, step = Math.floor(Date.now() / 1000 / STEP)) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac("sha1", decode(secret)).update(counter).digest();
  const offset = digest.at(-1) & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, "0");
}
// Returns the matching time step (one step of clock drift allowed) or null. Steps up to `lastStep` were already used.
export function matchTotp(secret, code, lastStep = 0, now = Date.now()) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return null;
  const current = Math.floor(now / 1000 / STEP);
  return [current, current - 1, current + 1].find((step) => step > lastStep && safeEqual(totp(secret, step), code)) ?? null;
}
export const totpUri = (secret, email) => `otpauth://totp/${encodeURIComponent(`CAMX.lk:${email}`)}?secret=${secret}&issuer=CAMX.lk&algorithm=SHA1&digits=6&period=${STEP}`;
