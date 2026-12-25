import { TEMPLATES } from "./templates.js";

const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const fill = (text, data) => text.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => (typeof data[key] === "string" || typeof data[key] === "number" ? String(data[key]) : ""));
const money = (value) => `LKR ${Number(value || 0).toLocaleString("en-LK", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const INK = "#111827";
const MUTED = "#5b6472";

function orderBlock({ order }) {
  if (!order) return { html: "", text: [] };
  const rows = order.items.map((item) => [`${item.name}${item.variantName ? ` (${item.variantName})` : ""} × ${item.quantity}`, money(item.unitPrice * item.quantity)]);
  const totals = [["Subtotal", money(order.subtotal)], ...(order.discountGiven ? [["Discount", `-${money(order.discountGiven)}`]] : []), ["Delivery", order.shipping ? money(order.shipping) : "Free"], ["Total", money(order.total)]];
  const tracking = order.trackingNumber ? [["Courier", order.courier || "-"], ["Tracking number", order.trackingNumber]] : [];
  const line = ([label, value], bold) => `<tr><td style="padding:8px 12px 8px 0;border-bottom:1px solid #e5e7eb;${bold ? "font-weight:600;" : ""}">${escape(label)}</td><td align="right" style="padding:8px 0;border-bottom:1px solid #e5e7eb;white-space:nowrap;${bold ? "font-weight:600;" : ""}">${escape(value)}</td></tr>`;
  return {
    html: `<p style="margin:24px 0 8px;color:${MUTED}">Order ${escape(order.orderId)}</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:15px;color:${INK}">${[...rows, ...totals.slice(0, -1), ...tracking].map((row) => line(row)).join("")}${line(totals.at(-1), true)}</table>`,
    text: ["", `Order ${order.orderId}`, ...[...rows, ...totals, ...tracking].map(([label, value]) => `${label}: ${value}`)],
  };
}
const codeBlock = ({ code }) => ({ html: `<p style="margin:24px 0;font-size:32px;letter-spacing:8px;font-weight:700;color:${INK}">${escape(code)}</p>`, text: ["", `Code: ${code}`] });
const BLOCKS = { order: orderBlock, code: codeBlock };

export function renderEmail(key, data = {}, override = null, brand = {}) {
  const base = TEMPLATES[key];
  if (!base) throw new Error(`Unknown email template: ${key}`);
  const wording = { ...base, ...(override ? { subject: override.subject, heading: override.heading, body: override.body } : {}) };
  const paragraphs = fill(wording.body, data).split(/\n\s*\n/).filter((part) => part.trim());
  const extra = BLOCKS[base.block]?.(data) || { html: "", text: [] };
  const heading = fill(wording.heading, data);
  const link = base.action && /^https?:\/\//.test(data.url || "") ? data.url : "";
  const footer = [brand.name || "CAMX.lk", brand.address, brand.phone, brand.email].filter(Boolean);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(heading)}</title></head>
<body style="margin:0;background:#f3f4f6;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:${INK}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:16px"><tr><td style="padding:32px 24px">
<p style="margin:0 0 24px;font-size:18px;font-weight:700">${escape(brand.name || "CAMX.lk")}</p>
<h1 style="margin:0 0 16px;font-size:24px;line-height:1.3">${escape(heading)}</h1>
${paragraphs.map((part) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.6">${escape(part).replace(/\n/g, "<br>")}</p>`).join("")}${extra.html}
${link ? `<p style="margin:28px 0 0"><a href="${escape(link)}" style="display:inline-block;padding:12px 24px;border-radius:999px;background:#1542f5;color:#ffffff;text-decoration:none;font-weight:600">${escape(base.action)}</a></p>` : ""}
</td></tr></table>
<p style="max-width:600px;margin:16px auto 0;font-size:13px;line-height:1.6;color:${MUTED}">${footer.map(escape).join("<br>")}</p>
</td></tr></table></body></html>`;
  const text = [heading, "", paragraphs.join("\n\n"), ...extra.text, ...(link ? ["", `${base.action}: ${link}`] : []), "", ...footer].join("\n");
  return { subject: fill(wording.subject, data).replace(/[\r\n]+/g, " ").slice(0, 200), html, text };
}
