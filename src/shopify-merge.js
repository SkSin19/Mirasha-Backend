// Works out what changed in Shopify since we last looked, and applies only that to a website
// product. `seen` is Shopify's product as it was then: a field that differs from `seen` was
// edited in Shopify; a field that doesn't is left alone, whatever the website says.

import { readFields } from "./shopify-fields.js";

const norm = (s) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/** Pairs our sizes with Shopify's: explicit id, SKU, name, or the only one on both sides. */
export function pairVariants(ours, theirs) {
  const free = new Set(theirs);
  const pairs = new Map();
  const take = (v, match) => {
    if (pairs.has(v)) return;
    const hit = [...free].find((t) => match(t, v));
    if (hit) {
      pairs.set(v, hit);
      free.delete(hit);
    }
  };
  for (const v of ours) take(v, (t) => v.shopifyVariantId && t.id === v.shopifyVariantId);
  for (const v of ours) take(v, (t) => t.sku && norm(t.sku) === norm(v.sku));
  for (const v of ours) take(v, (t) => norm(t.title) === norm(v.label));
  if (ours.length === 1 && theirs.length === 1) take(ours[0], () => true);
  return { pairs, extra: [...free] };
}

/** The parts of a Shopify product we follow, as plain data that can be stored. */
export function snapshot(node) {
  return {
    updatedAt: node.updatedAt,
    title: node.title,
    handle: node.handle,
    status: node.status,
    html: node.descriptionHtml ?? "",
    vendor: node.vendor ?? "",
    type: node.productType ?? "",
    tags: node.tags ?? [],
    fields: readFields(node),
    media: node.media.nodes.filter((m) => m.mediaContentType === "IMAGE").map((m) => ({ id: m.id, url: m.image?.url ?? null })),
    variants: node.variants.nodes.map((v) => ({ id: v.id, sku: v.sku ?? "", title: v.title, price: Number(v.price), cap: Number(v.compareAtPrice ?? 0) })),
  };
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const text = (html) =>
  html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|ul|ol)>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e) => {
      if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? all;
      const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** Splits a Shopify description back into our fields (the reverse of descriptionHtml). */
export function parseDescription(html) {
  let rest = String(html ?? "");
  let howToUse = "";
  let benefits = [];
  rest = rest.replace(/<p[^>]*>\s*<strong>\s*How to use:?\s*<\/strong>:?([\s\S]*?)<\/p>/i, (_all, use) => {
    howToUse = text(use);
    return "";
  });
  rest = rest.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/i, (_all, items) => {
    benefits = [...items.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => text(m[1])).filter(Boolean);
    return "";
  });
  return { description: text(rest), benefits, howToUse };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function mergeVariants(p, now, seen) {
  const { pairs, extra } = pairVariants(p.variants, now.variants);
  const before = new Map(seen.variants.map((v) => [v.id, v]));
  const linkedThen = pairVariants(p.variants, seen.variants).pairs;
  const out = [];
  for (const v of p.variants) {
    const t = pairs.get(v);
    // it was in Shopify last time and isn't now: removed there
    if (!t && linkedThen.has(v)) continue;
    const old = t && before.get(t.id);
    if (!old || same(old, t)) {
      out.push(v);
      continue;
    }
    const next = { ...v };
    if (old.price !== t.price) next.price = t.price;
    if (old.cap !== t.cap || old.price !== t.price) next.mrp = Math.max(t.price, t.cap);
    if (old.title !== t.title && t.title !== "Default Title") next.label = t.title;
    if (old.sku !== t.sku && t.sku) next.sku = t.sku;
    out.push(next);
  }
  for (const t of extra) if (!before.has(t.id)) out.push(newVariant(t));
  return out.length ? out : p.variants; // a product always keeps at least one size
}

export const newVariant = (t) => ({
  sku: t.sku || `SHOP-${t.id.split("/").pop()}`,
  label: t.title === "Default Title" ? "Standard" : t.title,
  price: t.price,
  mrp: Math.max(t.price, t.cap),
  stock: 0, // filled in by the stock step right after
  shopifyVariantId: t.id,
});

/**
 * @param pending parts edited on the website that haven't reached Shopify yet: those win
 * @returns { set, seen } fields to save on the website, and the new `seen`
 */
export function mergeProduct(p, now, seen, { pending = new Set(), imported = false } = {}) {
  const set = {};
  const nextSeen = { ...now };
  if (!pending.has("title")) {
    if (now.title !== seen.title) set.name = now.title;
    if (now.handle !== seen.handle) set.slug = now.handle;
  }
  // a product that came from Shopify stays hidden until an admin has completed it
  if (!pending.has("status") && now.status !== seen.status && !(imported && now.status === "ACTIVE")) set.isActive = now.status === "ACTIVE";
  if (!pending.has("description") && now.html !== seen.html) {
    const a = parseDescription(seen.html);
    const b = parseDescription(now.html);
    for (const k of Object.keys(b)) if (!same(a[k], b[k])) set[k] = b[k];
  }
  // (older snapshots don't have these yet: then this look only remembers them)
  if (!pending.has("kind")) {
    if (seen.vendor !== undefined && now.vendor !== seen.vendor && now.vendor) set.brand = now.vendor;
    if (seen.type !== undefined && now.type !== seen.type) set.form = now.type;
  }
  if (seen.tags && !pending.has("tags") && !same(now.tags, seen.tags)) {
    const has = (list, t) => list.some((x) => norm(x) === norm(t));
    set.tags = [...(p.tags ?? []).filter((t) => !has(seen.tags, t) || has(now.tags, t)), ...now.tags.filter((t) => !has(seen.tags, t) && !has(p.tags ?? [], t))];
  }
  const ids = (s) => s.media.map((m) => m.id);
  if (seen.sentImages) {
    // these are the photos we just sent: remember them, but keep our own copies on the website
    if (now.media.some((m) => !m.url)) nextSeen.sentImages = true;
  } else if (!pending.has("images") && !same(ids(now), ids(seen))) {
    if (now.media.every((m) => m.url)) {
      if (now.media.length) set.images = now.media.map((m) => m.url);
    } else {
      // Shopify is still processing a new photo: look again next time
      nextSeen.media = seen.media;
      nextSeen.updatedAt = null;
    }
  }
  if (!pending.has("variants") && !same(now.variants, seen.variants)) {
    const variants = mergeVariants(p, now, seen);
    if (!same(variants, p.variants)) set.variants = variants;
  } else if (pending.has("variants")) {
    // our own size edit wins, but a size that is new in Shopify still joins
    const before = new Set(seen.variants.map((v) => v.id));
    const added = pairVariants(p.variants, now.variants).extra.filter((v) => !before.has(v.id));
    if (added.length) set.variants = [...p.variants, ...added.map(newVariant)];
  }
  for (const k of Object.keys(set)) if (same(set[k], p[k])) delete set[k];
  if (set.isActive === true && p.isActive === undefined) delete set.isActive;
  return { set, seen: nextSeen };
}

/** A product created in Shopify, ready to be completed in our admin. */
export function newProduct(now, { brand = "Mirasha", type = "", tags = [] } = {}) {
  return {
    slug: now.handle,
    name: now.title,
    tagline: "",
    brand,
    category: "",
    form: type,
    ...parseDescription(now.html),
    images: now.media.map((m) => m.url).filter(Boolean),
    variants: now.variants.map(newVariant),
    tags,
    keyIngredients: [], doshas: [], dosage: "", precautions: [], certifications: [], faq: [],
    shelfLife: "", storage: "", manufacturer: "", countryOfOrigin: "India", ayushLicense: "",
    gstRate: 18, currency: "INR", rating: 0, reviewCount: 0,
    isFeatured: false, isBestseller: false, isCombo: false, isActive: false,
  };
}
