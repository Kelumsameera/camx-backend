import { mkdir, writeFile } from "node:fs/promises";
import nodemailer from "nodemailer";
import { currentEnvironment } from "../config/database.js";

const LOCAL = /^(127\.0\.0\.1|localhost|mailpit)$/;
export const captured = []; // Filled only when tests run.

// Development and tests can never reach a real mailbox: they write files, or use a mail catcher on this machine.
export function mailMode(env = process.env) {
  const name = currentEnvironment(env);
  if (name === "test") return "memory";
  if (name === "development") return env.SMTP_HOST ? (LOCAL.test(env.SMTP_HOST) ? "smtp" : "refused") : "file";
  if (name === "staging" && !env.MAIL_REDIRECT_TO) return "off"; // Staging may hold copies of real addresses.
  if (env.SMTP_HOST) return "smtp";
  return env.EMAIL && env.GMAIL_APP_PASSWORD ? "gmail" : "off";
}
export const mailEnabled = () => !["off", "refused"].includes(mailMode()) && process.env.MAIL_DISABLED !== "true";

let transporter;
function transport(mode) {
  return (transporter ||= nodemailer.createTransport(mode === "gmail"
    ? { service: "gmail", auth: { user: process.env.EMAIL, pass: process.env.GMAIL_APP_PASSWORD } }
    : { host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT) || 587, secure: process.env.SMTP_SECURE === "true", ...(process.env.SMTP_USER ? { auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } } : {}) }));
}

// Connects and signs in without sending anything.
export async function checkTransport() {
  const mode = mailMode();
  if (mode === "file") return { ok: true, mode, message: "Development mode: messages are written to the .mail folder." };
  if (!mailEnabled() || mode === "memory") return { ok: false, mode, message: "Email is not configured. Set SMTP_HOST, or EMAIL and GMAIL_APP_PASSWORD, on the server." };
  try { await transport(mode).verify(); return { ok: true, mode, message: "The mail server accepted the sign-in." }; }
  catch (error) { return { ok: false, mode, message: `The mail server refused: ${String(error.response || error.code || error.message).slice(0, 200)}` }; }
}

export async function deliver({ id, to, subject, html, text }) {
  const mode = mailMode();
  if (!mailEnabled()) throw new Error("Email is not configured");
  if (mode === "memory") {
    if (captured.fail) throw new Error(captured.fail);
    captured.push({ id, to, subject, html, text });
    return;
  }
  if (mode === "file") {
    await mkdir(".mail", { recursive: true });
    await writeFile(`.mail/${new Date().toISOString().replace(/[:.]/g, "-")}-${id}.html`, `<!-- To: ${to.replace(/-->/g, "")} | ${subject.replace(/-->/g, "")} -->\n${html}`);
    return;
  }
  const redirect = currentEnvironment() === "staging" ? process.env.MAIL_REDIRECT_TO : "";
  const from = process.env.MAIL_FROM || process.env.EMAIL;
  // The same Message-ID on a retry lets mail servers drop a message that was in fact delivered the first time.
  await transport(mode).sendMail({ from, to: redirect || to, subject: redirect ? `[${to}] ${subject}` : subject, html, text, messageId: `<${id}@camx.lk>`, ...(process.env.MAIL_REPLY_TO ? { replyTo: process.env.MAIL_REPLY_TO } : {}) });
}
