// What may come in. Every request body goes through cleanInput; what admins save is also checked field by
// field with the lists below. A field that isn't in the list is not saved, so a new product field needs a line here.
import { isLive } from "./config/db.js";

const fail = (message) => Object.assign(new Error(message), { status: 400 });

// Invisible characters nobody types: control characters, and the ones that turn text around so that it reads
// differently than it is ("gpj.exe"). The joiners that Hindi and emoji need are not among them.
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069\ufeff]/g;
export const clean = (v) => String(v).toWellFormed().replace(HIDDEN, "");

/** Text from a visitor: one string, without hidden characters, not longer than `max`. */
export const text = (v, max = 120) => (["string", "number"].includes(typeof v) ? clean(v).trim().slice(0, max) : "");
/** A person's name: also without the characters that only make sense in code. */
export const personName = (v, max = 80) => text(v, 400).replace(/[<>{}\\]/g, "").replace(/\s+/g, " ").trim().slice(0, max);

const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
/** An email in small letters, or "" when it isn't one. */
export function email(v) {
  const e = text(v, 300).toLowerCase();
  return e.length <= 254 && EMAIL.test(e) ? e : "";
}

const COMMON = new Set(["password", "password1", "password12", "password123", "passw0rd", "12345678", "123456789", "1234567890", "87654321", "11111111", "00000000", "qwertyui", "qwerty123", "qwertyuiop", "abcd1234", "abc12345", "iloveyou", "admin123", "welcome1", "welcome123", "india123", "mirasha1", "mirasha123"]);
/** Checks a new password. Throws with a text for the person. */
export function newPassword(v, { email: mail = "" } = {}) {
  const password = typeof v === "string" ? v : "";
  if (password.length < 8) throw fail("Password must be at least 8 characters");
  if (password.length > 200) throw fail("Password can be at most 200 characters");
  const plain = password.toLowerCase();
  if (COMMON.has(plain) || /^(.)\1+$/.test(plain) || (mail && (plain === mail || plain === mail.split("@")[0]))) throw fail("This password is too easy to guess. Please choose another one.");
  return password;
}

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const MAX_DEPTH = 12;
const MAX_PARTS = 20_000;

function walk(value, depth, seen) {
  if (++seen.parts > MAX_PARTS || depth > MAX_DEPTH) throw fail("This request is too complicated.");
  if (typeof value === "string") return clean(value);
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = walk(value[i], depth + 1, seen);
    return value;
  }
  for (const key of Object.keys(value)) {
    // "$..." are commands to the database, the others reach into JavaScript itself
    if (key.startsWith("$") || FORBIDDEN.has(key)) throw fail("This request isn't valid.");
    if (!/password/i.test(key)) value[key] = walk(value[key], depth + 1, seen); // a password stays exactly as typed
  }
  return value;
}

/**
 * Changes may only be asked for by our own pages. The session cookie already stays away from other websites
 * (SameSite), this is the second lock: browsers say themselves where a request comes from.
 */
export function ownPagesOnly(req, _res, next) {
  const changes = !["GET", "HEAD", "OPTIONS"].includes(req.method);
  const allowed = (process.env.CLIENT_ORIGIN || "http://localhost:3000").split(",").map((o) => o.trim());
  if (changes && req.headers["sec-fetch-site"] === "cross-site" && !allowed.includes(req.headers.origin)) throw Object.assign(new Error("This request came from another website."), { status: 403 });
  next();
}

/** For every request with a JSON body. */
export function cleanInput(req, _res, next) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) walk(req.body, 0, { parts: 0 });
  next();
}

// ---------- what admins may save ----------

const words = (name) => name.replace(/([A-Z])/g, " $1").toLowerCase();
const str = (max) => (v, name) => {
  if (!["string", "number", "boolean"].includes(typeof v)) throw fail(`${words(name)}: please enter text.`);
  const s = clean(v);
  if (s.length > max) throw fail(`${words(name)}: at most ${max} characters.`);
  return s;
};
const num = (min, max, whole = false) => (v, name) => {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max || (whole && !Number.isInteger(n))) throw fail(`${words(name)}: please enter a ${whole ? "whole " : ""}number from ${min} to ${max}.`);
  return n;
};
const bool = (v, name) => {
  if (typeof v !== "boolean") throw fail(`${words(name)}: expected yes or no.`);
  return v;
};
const oneOf = (...options) => (v, name) => {
  if (!options.includes(v)) throw fail(`${words(name)}: choose one of ${options.join(", ")}.`);
  return v;
};
const matching = (max, pattern, hint) => (v, name) => {
  const s = str(max)(v, name).trim();
  if (s && !pattern.test(s)) throw fail(`${words(name)}: ${hint}`);
  return s;
};
const slug = (v, name) => {
  const s = matching(200, /^[\p{L}\p{M}\p{N}_-]+$/u, "only letters, numbers and dashes.")(v, name);
  if (!s) throw fail(`${words(name)}: please fill this in.`);
  return s;
};
// "javascript:" and the like must never end up behind a button
const link = matching(1000, /^(\/(?![/\\])|#|https?:\/\/[^\s]+$|mailto:|tel:)/i, "please use an address that starts with / or https://");
const media = matching(1000, /^(\/(?![/\\])|https?:\/\/)[^\s"'<>\\]*$/i, "please use an uploaded file or an address that starts with https://");
const list = (item, max) => (v, name) => {
  if (!Array.isArray(v)) throw fail(`${words(name)}: expected a list.`);
  if (v.length > max) throw fail(`${words(name)}: at most ${max} entries.`);
  return v.map((x) => item(x, name));
};
/** One row with these fields. Small extra values stay (ids that Shopify gave), anything else is left out. */
const row = (fields, needed = []) => (v, name) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw fail(`${words(name)}: an entry isn't valid.`);
  const out = {};
  for (const [key, value] of Object.entries(v)) {
    if (value === undefined || value === null) continue;
    if (Object.hasOwn(fields, key)) out[key] = fields[key](value, `${name} ${key}`);
    else if (/^\w{1,40}$/.test(key) && ["string", "number", "boolean"].includes(typeof value) && String(value).length <= 200) out[key] = value;
  }
  for (const key of needed) if (out[key] === undefined) throw fail(`${words(name)}: ${words(key)} is missing.`);
  return out;
};

const line = str(300);
const long = str(20_000);
const money = num(0, 10_000_000);
const order = num(-1_000_000, 1_000_000);

const variants = (v, name) => {
  const all = list(row({ sku: str(100), label: str(200), price: money, mrp: money, stock: num(-1_000_000, 10_000_000, true) }, ["sku", "price"]), 100)(v, name);
  if (!all.length) throw fail("variants: a product needs at least one size with a price.");
  return all.map((x) => ({ ...x, label: x.label ?? "", mrp: x.mrp ?? x.price, stock: x.stock ?? 0 }));
};

const SAVED = {
  products: {
    name: line, slug, tagline: line, category: str(200), collections: list(str(200), 100), onHome: bool, sanskritName: line, brand: line, form: line, description: long,
    images: list(media, 40), variants, benefits: list(str(1000), 60), keyIngredients: list(row({ name: line, latin: line, amount: line, role: str(1000) }), 80), doshas: list(oneOf("Vata", "Pitta", "Kapha"), 3),
    dosage: str(2000), howToUse: long, precautions: list(str(1000), 60), certifications: list(line, 40), tags: list(line, 100), shelfLife: line, storage: str(2000), manufacturer: str(2000), countryOfOrigin: line,
    ayushLicense: line, faq: list(row({ q: str(1000), a: str(5000) }), 60), seoTitle: line, seoDescription: str(1000), isCombo: bool, components: list(row({ slug: str(200), name: line, sku: str(100), label: str(200), quantity: num(1, 1000, true) }), 40),
    isFeatured: bool, isBestseller: bool, isActive: bool, rating: num(0, 5), reviewCount: num(0, 10_000_000, true), currency: oneOf("INR"), gstRate: num(0, 100),
  },
  categories: { name: line, slug, description: str(5000), order },
  offers: { title: line, detail: str(1000), code: str(60), link, order, active: bool },
  coupons: { code: matching(60, /^[\p{L}\p{N}_-]+$/u, "only letters, numbers and dashes."), description: str(1000), type: oneOf("percent", "flat"), value: money, minOrder: money, minItems: num(0, 1000, true), firstOrderOnly: bool, hidden: bool, active: bool },
  posts: {
    title: line, slug, excerpt: str(2000), category: line, cover: media, readMinutes: num(0, 1000), publishedAt: matching(40, /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/, "please write the date like 2026-12-31."),
    relatedProducts: list(str(200), 40), sections: list(row({ heading: line, body: list(long, 60), points: list(str(3000), 60) }), 80), published: bool,
  },
  testimonials: { name: line, city: line, product: line, rating: num(0, 5), quote: str(5000), order, active: bool },
  videos: { kind: oneOf("instagram", "youtube", "mp4"), url: media, title: line, poster: media, order, active: bool },
  knowledge: { title: line, body: str(100_000) },
  settings: {
    siteName: line, domain: line, whatsappNumber: matching(30, /^\+?[\d\s-]+$/, "please enter digits only."), whatsappMessage: str(1000), instagramUrl: matching(500, /^https:\/\//i, "please use an address that starts with https://"),
    supportEmail: matching(254, /^[^\s@<>"]+@[^\s@<>"]+$/, "please enter an email address."), supportPhone: line, freeShippingAbove: money, shippingFee: money,
    dispatchNote: str(500), deliveryNote: str(500), returnNote: str(500), damageWindow: line, supportHours: line, businessName: line, businessAddress: str(1000), gstin: line, fssai: line,
    foundedYear: matching(4, /^(19|20)\d\d$/, "please enter the year, like 2026."), founderName: line,
    grievanceOfficer: str(1000), googleVerification: str(500), googleAnalyticsId: matching(20, /^G-[A-Z0-9]{4,16}$/, "please enter the ID that starts with G-"), googleBusinessUrl: matching(500, /^https:\/\/((www\.)?google\.[a-z.]{2,6}\/maps|maps\.google\.[a-z.]{2,6}|maps\.app\.goo\.gl|share\.google|g\.page)([/?]|$)/i, "please use the Share link of the profile, not the page where you manage it."), bingVerification: str(500),
    popup: (v, name) => (v === null ? null : row({ active: bool, eyebrow: line, title: line, text: str(2000), image: media, button: line, link, code: str(60), delay: num(0, 60), repeat: oneOf("daily", "always", "once") })(v, name)),
  },
};
const REQUIRED = { products: ["name", "slug", "category", "variants"], categories: ["name", "slug"], offers: ["title"], coupons: ["code", "type", "value"], posts: ["title", "slug"], testimonials: ["name", "quote"], videos: ["url"], knowledge: ["title", "body"] };

/**
 * The part of `doc` that may be saved in this collection, checked. `before`: the saved document when it is being
 * changed; what is sent back unchanged isn't questioned, so an old value never blocks another edit.
 */
export function checked(name, doc, before) {
  const fields = SAVED[name];
  const out = {};
  for (const [key, value] of Object.entries(doc ?? {})) {
    if (value === undefined) continue;
    if (!Object.hasOwn(fields, key)) {
      if (!isLive() && !(before && key in before)) console.warn(`[validate] ${name}.${key} isn't in src/validate.js and is not saved`);
      continue;
    }
    if (before && JSON.stringify(before[key]) === JSON.stringify(value)) {
      out[key] = value;
      continue;
    }
    const empty = value === null || (typeof value === "string" && !value.trim());
    if (empty && REQUIRED[name]?.includes(key)) throw fail(before ? `${words(key)}: this can't be empty.` : `Missing: ${key}`);
    out[key] = value === null ? null : fields[key](value, key);
  }
  if ((out.type ?? before?.type) === "percent" && (out.value ?? before?.value) > 100 && name === "coupons" && (out.value !== undefined || out.type !== undefined)) throw fail("value: a discount can be at most 100%.");
  return out;
}
