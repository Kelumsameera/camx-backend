import xss from "xss";

// Options to strip all dangerous script tags, iframes, javascript:, and event handlers
const xssOptions = {
  whiteList: {
    b: [],
    i: [],
    em: [],
    strong: [],
    a: ["href", "title", "target"],
    p: [],
    br: [],
    ul: [],
    ol: [],
    li: [],
    span: ["class"],
  },
  stripIgnoreTag: true,
  stripIgnoreTagBody: ["script", "style", "iframe", "object", "embed", "applet"],
};

const customXSS = new xss.FilterXSS(xssOptions);

export function sanitizeHtml(input) {
  if (typeof input !== "string") return input;
  return customXSS.process(input).trim();
}

export function sanitizeText(input) {
  if (typeof input !== "string") return input;
  // Strip all HTML tags completely for plain text fields
  return input.replace(/<[^>]*>?/gm, "").trim();
}

export function sanitizeObjectStrings(obj) {
  if (!obj) return obj;

  if (typeof obj === "string") {
    return sanitizeHtml(obj);
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeObjectStrings(item));
  }

  if (typeof obj === "object") {
    const result = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = sanitizeObjectStrings(value);
    }
    return result;
  }

  return obj;
}

export default { sanitizeHtml, sanitizeText, sanitizeObjectStrings };

// Page text written by staff: headings, lists, tables, links and images, never scripts, styles or frames.
const richXSS = new xss.FilterXSS({ ...xssOptions, whiteList: { ...xssOptions.whiteList, a: ["href", "title"], span: [], u: [], h2: [], h3: [], h4: [], hr: [], blockquote: [], table: [], thead: [], tbody: [], tr: [], th: ["colspan", "rowspan"], td: ["colspan", "rowspan"], img: ["src", "alt", "width", "height"] } });
export const sanitizeRichText = (input) => richXSS.process(input).trim();

const specificationXSS = new xss.FilterXSS({
  ...xssOptions,
  whiteList: { ...xssOptions.whiteList, table: [], thead: [], tbody: [], tfoot: [], tr: [], th: ["colspan", "rowspan"], td: ["colspan", "rowspan"], caption: [], h2: [], h3: [], h4: [], div: [], img: ["src", "alt", "width", "height"] },
});
export function sanitizeSpecifications(input) {
  const result = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return result;
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== "string" || ["__proto__", "constructor", "prototype"].includes(key)) continue;
    const safeKey = sanitizeText(key);
    if (safeKey === "featureData") {
      try {
        const features = JSON.parse(value);
        if (Array.isArray(features)) {
          result.featureData = JSON.stringify(features.filter(item => item && typeof item.title === "string" && typeof item.value === "string").map(item => ({ title: sanitizeText(item.title), value: sanitizeText(item.value), ...(typeof item.image === "string" && /^https?:\/\//i.test(item.image) ? { image: item.image } : {}) })));
          continue;
        }
      } catch { /* HTML imports are sanitized below. */ }
      result.featureData = specificationXSS.process(value).trim();
    } else result[safeKey] = sanitizeText(value);
  }
  return result;
}
