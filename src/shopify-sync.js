// Keeps the website's catalogue and the Shopify store in step (Shopify Admin API).
//
//  website -> Shopify  saving a product in our admin creates/updates it in Shopify. Only the parts
//                      that were edited are sent, so work done in Shopify isn't overwritten.
//  Shopify -> website  whatever was changed in Shopify since we last looked (shopify-merge.js).
//                      Shopify notifies us within seconds; a check every few minutes catches the rest.
//
// Nothing runs until an admin has compared both lists and switched the sync on.
// What still has to reach Shopify is remembered per product in `shopify_sync`, and retried.
import { randomUUID } from "node:crypto";
import { collection } from "./store/index.js";
import { audit, diff } from "./audit.js";
import { pullCoupons, retryCoupons } from "./shopify-coupons.js";
import { syncCollections } from "./shopify-collections.js";
import { changedKeys, COMBO_KEYS, comboUnknown, decodeFields, editedKeys, encodeFields, ensureDefinitions, FIELDS, NAMESPACE, readFields, sameValue, writeFields } from "./shopify-fields.js";
import { mergeProduct, newProduct, pairVariants, snapshot } from "./shopify-merge.js";
import { orderPrefix } from "./orders.js";
import { refreshSite } from "./site-refresh.js";
import { clearShopifyCache, shopifyEnabled, visibleHandles } from "./shopify.js";

const env = (k) => (process.env[k] ?? "").trim();
const fail = (status, message) => Object.assign(new Error(message), { status });
const norm = (s) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const SHOPIFY_ACTOR = { user: { _id: "shopify", email: "shopify", name: "Shopify" }, ip: null };
export const REQUIRED_SCOPES = ["write_products", "write_inventory", "read_locations", "write_publications"];
// the site works without these; they add coupons, and orders and tracking without manual webhooks
const OPTIONAL_SCOPES = ["write_discounts", "read_orders", "read_fulfillments"];

// ---------- connection ----------

function adminConfig() {
  const raw = env("SHOPIFY_STORE_DOMAIN").replace(/\/+$/, "");
  const id = env("SHOPIFY_CLIENT_ID");
  const secret = env("SHOPIFY_CLIENT_SECRET");
  const token = env("SHOPIFY_ADMIN_TOKEN"); // only for apps that already have a permanent token
  if (!raw || !(token || (id && secret))) return null;
  return { base: /^https?:\/\//i.test(raw) ? raw : `https://${raw}`, version: env("SHOPIFY_API_VERSION") || "2026-10", id, secret, token };
}

export const syncConfigured = () => adminConfig() !== null;

let cachedToken = null; // { value, until }

async function accessToken(cfg) {
  if (cfg.token) return cfg.token;
  if (cachedToken && cachedToken.until > Date.now()) return cachedToken.value;
  let res;
  try {
    res = await fetch(`${cfg.base}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: cfg.id, client_secret: cfg.secret }),
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw fail(502, "Couldn't reach Shopify.");
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.access_token) {
    console.error("[shopify-sync] token refused:", res.status, body?.error ?? "");
    throw fail(502, `Shopify refused the app's login (${body?.error ?? res.status}). Check the client ID and secret, and that the app is installed on this store.`);
  }
  // tokens last 24 hours; renew a little early
  cachedToken = { value: body.access_token, until: Date.now() + Math.max(60, (body.expires_in ?? 86399) - 300) * 1000 };
  return cachedToken.value;
}

export async function admin(query, variables = {}, attempt = 0) {
  const cfg = adminConfig();
  if (!cfg) throw fail(503, "The Shopify sync isn't set up yet.");
  const token = await accessToken(cfg);
  let res;
  try {
    res = await fetch(`${cfg.base}/admin/api/${cfg.version}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw fail(502, "Couldn't reach Shopify.");
  }
  if (res.status === 401 && !cfg.token && attempt === 0) {
    cachedToken = null;
    return admin(query, variables, 1);
  }
  const body = await res.json().catch(() => null);
  const throttled = res.status === 429 || body?.errors?.some?.((e) => e.extensions?.code === "THROTTLED");
  if (throttled && attempt < 4) {
    await sleep(1000 * (attempt + 1));
    return admin(query, variables, attempt + 1);
  }
  if (!res.ok || !body || body.errors) {
    const message = Array.isArray(body?.errors) ? body.errors[0]?.message : body?.errors;
    console.error("[shopify-sync] error", res.status, JSON.stringify(body?.errors ?? null)?.slice(0, 500));
    throw fail(502, `Shopify said: ${message ?? `error ${res.status}`}`);
  }
  return body.data;
}

/**
 * Permissions the store has approved. A token keeps the permissions it was issued with, so if
 * one we want is missing, ask with a fresh token (it may have been approved since).
 */
export async function grantedScopes({ fresh = false } = {}) {
  const read = async () => {
    const { currentAppInstallation: app } = await admin(`query syncScopes { currentAppInstallation { accessScopes { handle } } }`);
    return new Set(app.accessScopes.map((s) => s.handle));
  };
  const have = await read();
  if ([...REQUIRED_SCOPES, ...(fresh ? OPTIONAL_SCOPES : ["write_discounts"])].every((s) => have.has(s)) || adminConfig().token) return have;
  cachedToken = null;
  return read();
}

export function check(result) {
  const e = result?.userErrors?.[0];
  if (e) throw fail(409, `Shopify said: ${e.message}`);
  return result;
}

// ---------- state ----------

const KEY = { key: "shopify_sync" };

export async function syncEnabled() {
  return syncConfigured() && Boolean((await collection("settings").findOne(KEY))?.enabled);
}

async function saveSettings(set) {
  const col = collection("settings");
  return (await col.findOne(KEY)) ? col.updateOne(KEY, set) : col.insertOne({ ...KEY, ...set });
}

const stateOf = (productId) => collection("shopify_sync").findOne({ productId });

async function saveState(productId, set) {
  const col = collection("shopify_sync");
  return (await col.findOne({ productId })) ? col.updateOne({ productId }, set) : col.insertOne({ productId, ...set });
}

// One Shopify job at a time, so a stock pull never overlaps a product being sent.
let tail = Promise.resolve();
export function queue(job) {
  const run = tail.then(job, job);
  tail = run.catch(() => {});
  return run;
}

// ---------- reading Shopify ----------

const VARIANTS = `
query syncVariants($after: String) {
  productVariants(first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { id sku title price compareAtPrice inventoryQuantity inventoryItem { tracked } product { id handle title status updatedAt } }
  }
}`;

const METAFIELDS = `metafields(first: 50, namespace: "${NAMESPACE}") { nodes { key value } }`;
const DETAILS = `
query syncDetails($after: String) {
  products(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { id vendor productType tags ${METAFIELDS} } }
}`;

/** Every Shopify product with its sizes. */
async function readStore() {
  const products = new Map();
  let after = null;
  do {
    const { productVariants: page } = await admin(VARIANTS, { after });
    for (const { product, ...v } of page.nodes) {
      if (!products.has(product.id)) products.set(product.id, { ...product, variants: [] });
      products.get(product.id).variants.push(v);
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  // the extra boxes, tags and type: read for every product, so no edit depends on Shopify's "updated" time
  do {
    const { products: page } = await admin(DETAILS, { after });
    for (const d of page.nodes) if (products.has(d.id)) Object.assign(products.get(d.id), { vendor: d.vendor ?? "", type: d.productType ?? "", tags: d.tags ?? [], fields: readFields(d) });
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return [...products.values()];
}

const PRODUCT_FIELDS = `
  id handle title status tags updatedAt descriptionHtml vendor productType
  ${METAFIELDS}
  media(first: 20) { nodes { id mediaContentType ... on MediaImage { image { url } } } }
  options { name optionValues { name } }
  variants(first: 100) {
    nodes {
      id sku title inventoryQuantity price compareAtPrice
      selectedOptions { name value }
      inventoryItem { id inventoryLevels(first: 20) { nodes { location { id } quantities(names: ["available"]) { quantity } } } }
    }
  }`;

async function findProduct({ id, handles }) {
  if (id) {
    const { product } = await admin(`query syncProduct($id: ID!) { product(id: $id) { ${PRODUCT_FIELDS} } }`, { id });
    if (product) return product;
  }
  for (const handle of new Set(handles.filter(Boolean))) {
    const { productByIdentifier: product } = await admin(`query syncByHandle($handle: String!) { productByIdentifier(identifier: { handle: $handle }) { ${PRODUCT_FIELDS} } }`, { handle });
    if (product) return product;
  }
  return null;
}

let locationCache = null;
async function locationId() {
  if (env("SHOPIFY_LOCATION_ID")) return env("SHOPIFY_LOCATION_ID").replace(/^(\d+)$/, "gid://shopify/Location/$1");
  if (locationCache) return locationCache;
  const { locations } = await admin(`query syncLocations { locations(first: 20) { nodes { id name isActive fulfillsOnlineOrders } } }`);
  const active = locations.nodes.filter((l) => l.isActive);
  const chosen = active.find((l) => l.fulfillsOnlineOrders) ?? active[0];
  if (!chosen) throw fail(409, "The Shopify store has no active location to keep stock at.");
  return (locationCache = chosen.id);
}

// ---------- website -> Shopify ----------

const escapeHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function descriptionHtml(p) {
  const paragraphs = String(p.description ?? "").split(/\n{2,}/).filter((s) => s.trim());
  const list = (p.benefits ?? []).length ? `<ul>${p.benefits.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul>` : "";
  const use = p.howToUse ? `<p><strong>How to use:</strong> ${escapeHtml(p.howToUse)}</p>` : "";
  return paragraphs.map((t) => `<p>${escapeHtml(t.trim())}</p>`).join("") + list + use;
}

/** Shopify downloads images itself, so they need a public address. */
async function imageFiles(p) {
  const site = (env("PUBLIC_SITE_URL") || "https://www.mirasha.in").replace(/\/+$/, "");
  return (p.images ?? []).map((src) => ({ originalSource: /^https?:\/\//i.test(src) ? src : `${site}${src.startsWith("/") ? "" : "/"}${src}`, alt: p.name, contentType: "IMAGE" }));
}

const money = (n) => Number(n ?? 0).toFixed(2);
const statusFor = (p) => (p.isActive === false ? "DRAFT" : "ACTIVE");

export const ALL_PARTS = ["title", "description", "images", "tags", "status", "variants", "kind", "details"];

/** Which parts of a product an edit touched. Stock is tracked separately. */
export function editedParts(before, after) {
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const sizes = (p) => (p.variants ?? []).map((v) => [v.sku, v.label, v.price, v.mrp]);
  const parts = [];
  if (before.name !== after.name || before.slug !== after.slug) parts.push("title");
  if (!same(before.description, after.description) || !same(before.benefits, after.benefits) || !same(before.howToUse, after.howToUse)) parts.push("description");
  if (!same(before.images, after.images)) parts.push("images");
  if (!same(before.tags, after.tags)) parts.push("tags");
  if (statusFor(before) !== statusFor(after)) parts.push("status");
  if (!same(sizes(before), sizes(after))) parts.push("variants");
  if (before.brand !== after.brand || before.form !== after.form) parts.push("kind");
  parts.push(...editedKeys(before, after).map((k) => `details:${k}`));
  return parts;
}

const SET = `
mutation syncSet($identifier: ProductSetIdentifiers, $input: ProductSetInput!) {
  productSet(identifier: $identifier, input: $input, synchronous: true) {
    product { ${PRODUCT_FIELDS} }
    userErrors { field message }
  }
}`;

async function setStock(variant, wanted, location) {
  const item = variant.inventoryItem;
  const levels = item.inventoryLevels.nodes.map((l) => ({ id: l.location.id, available: l.quantities[0]?.quantity ?? 0 }));
  const here = levels.find((l) => l.id === location);
  // the website shows one total, so stock held at other locations is left alone and counted
  const elsewhere = levels.filter((l) => l !== here).reduce((s, l) => s + l.available, 0);
  const quantity = Math.max(0, wanted - elsewhere);
  if (!here) {
    const r = await admin(
      `mutation syncActivate($item: ID!, $location: ID!, $available: Int, $key: String!) {
        inventoryActivate(inventoryItemId: $item, locationId: $location, available: $available) @idempotent(key: $key) { userErrors { field message } }
      }`,
      { item: item.id, location, available: quantity, key: randomUUID() }
    );
    check(r.inventoryActivate);
  } else if (here.available !== quantity) {
    const r = await admin(
      `mutation syncStock($input: InventorySetQuantitiesInput!, $key: String!) {
        inventorySetQuantities(input: $input) @idempotent(key: $key) { userErrors { field message } }
      }`,
      // changeFromQuantity: Shopify refuses if something sold in between; it's then retried
      { key: randomUUID(), input: { name: "available", reason: "correction", quantities: [{ inventoryItemId: item.id, locationId: location, quantity, changeFromQuantity: here.available }] } }
    );
    check(r.inventorySetQuantities);
  }
}

async function publishEverywhere(id) {
  const { publications } = await admin(`query syncPublications { publications(first: 25) { nodes { id } } }`);
  if (!publications.nodes.length) return;
  const r = await admin(
    `mutation syncPublish($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { field message } } }`,
    { id, input: publications.nodes.map((p) => ({ publicationId: p.id })) }
  );
  check(r.publishablePublish);
}

/** Finds the product and size behind each item of a combo, on either side. */
async function comboLinks() {
  const states = await allStates();
  const ids = new Map();
  const items = new Map();
  const sizes = new Set();
  for (const p of await collection("products").find({})) {
    for (const v of p.variants ?? []) sizes.add(`${p.slug}/${v.sku}`);
    const seen = states.get(p._id)?.seen;
    if (!seen?.variants) continue;
    for (const [v, t] of pairVariants(p.variants, seen.variants).pairs) {
      ids.set(`${p.slug}/${v.sku}`, t.id);
      items.set(t.id, { slug: p.slug, name: p.name, sku: v.sku, label: v.label });
    }
  }
  return { idOf: (slug, sku) => ids.get(`${slug}/${sku}`) ?? null, of: (id) => items.get(id) ?? null,
    /** items that exist on the website but haven't reached Shopify yet */
    waiting: (p) => (p.components ?? []).some((c) => sizes.has(`${c.slug}/${c.sku}`) && !ids.has(`${c.slug}/${c.sku}`)),
  };
}

/** The extra boxes that still have to be sent: all of them, or only the edited ones. */
const pendingKeys = (parts) => FIELDS.map((f) => f.key).filter((k) => parts.has("details") || parts.has(`details:${k}`));

/** Sends what's waiting in this product's sync state. Throws when Shopify refuses. */
async function send(p, state) {
  const parts = new Set(state.parts ?? []);
  const stock = state.stock ?? {};
  const removed = new Set((state.removed ?? []).map(norm));
  const existing = await findProduct({ id: state.shopifyId, handles: [p.slug, state.oldSlug] });
  if (!existing) ALL_PARTS.forEach((x) => parts.add(x));
  else if (state.seen) {
    // take over anything edited in Shopify meanwhile, before sending our own edit
    const log = [];
    p = await applyChanges(p, existing, state, log);
    if (log.length) await audit(SHOPIFY_ACTOR, { action: "sync", resource: "products", changes: log, summary: `${log.length} change${log.length === 1 ? "" : "s"} from Shopify` });
  }

  const input = {};
  if (parts.has("title")) Object.assign(input, { title: p.name, handle: p.slug });
  if (parts.has("description")) input.descriptionHtml = descriptionHtml(p);
  if (parts.has("images") && p.images?.length) input.files = await imageFiles(p);
  if (parts.has("status")) input.status = statusFor(p);
  if (parts.has("tags")) {
    const dropped = new Set((state.removedTags ?? []).map(norm));
    input.tags = [...new Set([...(existing?.tags ?? []).filter((t) => !dropped.has(norm(t))), ...(p.tags ?? [])])];
  }
  if (!existing || parts.has("kind")) Object.assign(input, { vendor: p.brand || "Mirasha", productType: p.form || "" });

  const stockSkus = Object.keys(stock).map(norm);
  let location = null;
  if (parts.has("variants")) {
    const theirs = existing?.variants.nodes ?? [];
    const { pairs, extra } = pairVariants(p.variants, theirs);
    // productSet deletes any size we leave out, so only allow that for ones removed on the website
    const unknown = extra.filter((v) => !removed.has(norm(v.sku)) && !removed.has(norm(v.title)));
    if (unknown.length) throw fail(409, `Shopify has a size the website doesn't: ${unknown.map((v) => v.title).join(", ")}. Add it on the website, or delete it in Shopify, then send again.`);
    if ((existing?.options ?? []).length > 1) throw fail(409, "This product has more than one option in Shopify (for example size and flavour). Change its sizes and prices in Shopify.");

    const option = existing?.options[0];
    const isDefault = option?.name === "Title" && option.optionValues[0]?.name === "Default Title";
    const keepDefault = isDefault && p.variants.length === 1;
    const optionName = option && !isDefault ? option.name : keepDefault ? "Title" : "Size";
    const label = (v) => (keepDefault ? "Default Title" : v.label || "Standard");
    input.productOptions = [{ name: optionName, position: 1, values: p.variants.map((v) => ({ name: label(v) })) }];
    if (p.variants.some((v) => !pairs.has(v))) location = await locationId();
    input.variants = p.variants.map((v, i) => {
      const match = pairs.get(v);
      return {
        ...(match ? { id: match.id } : { inventoryItem: { tracked: true }, inventoryQuantities: [{ locationId: location, name: "available", quantity: Math.max(0, Math.round(v.stock ?? 0)) }] }),
        ...(match && stockSkus.includes(norm(v.sku)) ? { inventoryItem: { tracked: true } } : {}),
        position: i + 1,
        sku: v.sku,
        price: money(v.price),
        compareAtPrice: Number(v.mrp) > Number(v.price) ? money(v.mrp) : null,
        optionValues: [{ optionName, name: label(v) }],
      };
    });
  }

  let product = existing;
  if (Object.keys(input).length) {
    const r = await admin(SET, { identifier: existing ? { id: existing.id } : null, input });
    product = check(r.productSet).product;
  }
  // remember the link straight away, so a failure below can't create a second product
  await saveState(p._id, { shopifyId: product.id, seen: { ...snapshot(product), ...(input.files && { sentImages: true }) }, ...(p.isActive !== false && { imported: false }) });

  let keys = pendingKeys(parts);
  if (keys.length) {
    const combos = await comboLinks();
    if (keys.some((k) => COMBO_KEYS.includes(k))) {
      // a combo can be sent before the products in it: its contents follow once those are there
      const early = combos.waiting(p);
      if (early) keys = keys.filter((k) => !COMBO_KEYS.includes(k));
      await saveState(p._id, { comboTodo: early ? "send" : null });
    }
    await writeFields(admin, check, product.id, encodeFields(p, combos), keys);
    const written = await findProduct({ id: product.id, handles: [] });
    if (written) {
      const { seen } = (await stateOf(p._id)) ?? {};
      await saveState(p._id, { seen: { ...seen, fields: readFields(written) } });
    }
  }

  if (existing && stockSkus.length) {
    const { pairs } = pairVariants(p.variants, product.variants.nodes);
    location ??= await locationId();
    for (const v of p.variants) {
      const match = pairs.get(v);
      if (match && stockSkus.includes(norm(v.sku))) await setStock(match, Math.max(0, Math.round(v.stock ?? 0)), location);
    }
  }
  if (!existing || state.publish) await publishEverywhere(product.id);
  [p.slug, state.oldSlug].forEach((h) => h && clearShopifyCache(h));
  return { created: !existing };
}

const CLEAN = { status: "synced", error: null, parts: [], stock: {}, removed: [], removedTags: [], oldSlug: null, publish: false, archive: false };

function run(productId) {
  return queue(async () => {
    const state = await stateOf(productId);
    if (!state) return { ok: true };
    try {
      if (state.archive) {
        const found = await findProduct({ id: state.shopifyId, handles: [state.oldSlug] });
        if (found) check((await admin(SET, { identifier: { id: found.id }, input: { status: "ARCHIVED" } })).productSet);
        await collection("shopify_sync").deleteOne({ productId });
        clearShopifyCache(state.oldSlug);
        return { ok: true };
      }
      const p = await collection("products").findOne({ _id: productId });
      if (!p) return { ok: true };
      const result = await send(p, state);
      // edited again while this was being sent: leave it waiting, its own run comes next
      if ((await stateOf(productId))?.rev === state.rev) await saveState(productId, { ...CLEAN, syncedAt: new Date().toISOString() });
      return { ok: true, ...result };
    } catch (err) {
      console.error("[shopify-sync]", err.message);
      await saveState(productId, { status: "error", error: err.message });
      return { ok: false, error: err.message };
    }
  });
}

/**
 * Remembers what an edit changed, before the product itself is saved: a stock pull that is
 * running right now then knows not to put the old number back.
 */
export async function noteEdit(before, after) {
  if (!(await syncEnabled())) return false;
  const old = (await stateOf(before._id)) ?? {};
  const was = (v) => (before.variants ?? []).find((b) => norm(b.sku) === norm(v.sku)) ?? (before.variants ?? []).find((b) => norm(b.label) === norm(v.label));
  const now = new Set((after.variants ?? []).map((v) => norm(v.sku)));
  const stock = { ...(old.stock ?? {}) };
  for (const v of after.variants ?? []) if (was(v) && was(v).stock !== v.stock) stock[v.sku] = v.stock;
  const parts = editedParts(before, after);
  if (!parts.length && !Object.keys(stock).length) return false;
  const gone = (before.variants ?? []).filter((v) => !now.has(norm(v.sku)));
  await saveState(before._id, {
    status: "waiting",
    rev: randomUUID(),
    parts: [...new Set([...(old.parts ?? []), ...parts])],
    stock,
    removed: [...new Set([...(old.removed ?? []), ...gone.flatMap((v) => [v.sku, v.label])])].filter(Boolean),
    removedTags: [...new Set([...(old.removedTags ?? []), ...(before.tags ?? []).filter((t) => !(after.tags ?? []).includes(t))])],
    oldSlug: before.slug !== after.slug ? before.slug : old.oldSlug ?? null,
  });
  return true;
}

export const pushEdit = (productId) => run(productId);

export async function pushNew(p) {
  if (!(await syncEnabled())) return null;
  await saveState(p._id, { ...CLEAN, status: "waiting", rev: randomUUID(), parts: ALL_PARTS, stock: Object.fromEntries(p.variants.map((v) => [v.sku, v.stock])) });
  return run(p._id);
}

/** Deleted on the website: archived in Shopify (can be restored there), never deleted. */
export async function pushDelete(p) {
  if (!(await syncEnabled())) return null;
  await saveState(p._id, { status: "waiting", archive: true, oldSlug: p.slug });
  return run(p._id);
}

/** Admin pressed "Use website": send everything about one product, stock included. */
export async function pushAll(p) {
  await saveState(p._id, { status: "waiting", rev: randomUUID(), parts: ALL_PARTS, stock: Object.fromEntries(p.variants.map((v) => [v.sku, v.stock])), publish: true });
  return run(p._id).finally(schedulePull); // places it in its collections, and completes combos
}

/**
 * An open editor holds the sizes from when it was opened. Numbers the admin didn't touch keep
 * today's value, so saving a new photo doesn't undo sales or a price changed in Shopify since.
 * A size that appeared in the meantime is kept too. `base` is { sku: { price, mrp, stock } } as
 * the editor loaded it.
 */
export function keepCurrent(variants, before, base) {
  if (!Array.isArray(variants) || !base) return variants;
  const current = new Map((before.variants ?? []).map((v) => [v.sku, v]));
  const sent = new Set(variants.map((v) => v.sku));
  const appeared = (before.variants ?? []).filter((v) => !base[v.sku] && !sent.has(v.sku));
  const kept = variants.map((v) => {
    const now = current.get(v.sku);
    if (!now || !base[v.sku]) return v;
    const untouched = ["price", "mrp", "stock"].filter((k) => base[v.sku][k] !== undefined && base[v.sku][k] === v[k]);
    return { ...v, ...Object.fromEntries(untouched.map((k) => [k, now[k]])) };
  });
  return [...kept, ...appeared];
}

// ---------- Shopify -> website ----------

const linkTo = (p, store, states) => {
  const id = states.get(p._id)?.shopifyId;
  return store.find((s) => s.id === id) ?? store.find((s) => s.handle === p.slug) ?? null;
};

const allStates = async () => new Map((await collection("shopify_sync").find({})).map((s) => [s.productId, s]));

const show = (v) => (Array.isArray(v) ? v.map((x) => (x?.price !== undefined ? `${x.label} ₹${x.price}` : x?.name ?? x?.q ?? x)).join(", ") : v);

/** Enough to sell: a photo and a price. Everything else on the page can be missing. */
const sellable = (p) => p.images?.length > 0 && p.variants?.[0]?.price > 0;

/** Applies what changed in Shopify to one product. Returns the product as it is now. */
async function applyChanges(p, theirs, state, log) {
  const now = snapshot(theirs);
  if (!state?.seen) {
    // first look at this product: only remember it. Existing differences are for the admin to settle.
    await saveState(p._id, { shopifyId: theirs.id, seen: now });
    return p;
  }
  const pending = new Set(state.parts ?? []);
  const { set, seen } = mergeProduct(p, now, state.seen, { pending, imported: state.imported });
  if (state.seen.fields) {
    const waiting = pendingKeys(pending);
    const keys = changedKeys(now.fields, state.seen.fields).filter((k) => !waiting.includes(k));
    if (keys.length) {
      const combos = await comboLinks();
      if (keys.some((k) => COMBO_KEYS.includes(k))) await saveState(p._id, { comboTodo: comboUnknown(now.fields, combos) ? "read" : null });
      const found = decodeFields(now.fields, keys, combos);
      for (const [k, v] of Object.entries(found)) if (JSON.stringify(v) !== JSON.stringify(p[k])) set[k] = v;
    }
  }
  if (set.slug && (await collection("products").findOne({ slug: set.slug }))) delete set.slug;
  let item = p;
  if (Object.keys(set).length) {
    item = await collection("products").updateOne({ _id: p._id }, set);
    for (const [field, to] of Object.entries(set)) log.push({ field: `${p.name}: ${field}`, from: show(p[field]), to: show(to) });
  }
  await saveState(p._id, { shopifyId: theirs.id, seen });
  return item;
}

const detailsDiffer = (s, seen) => !seen.fields || changedKeys(s.fields, seen.fields).length > 0 || s.vendor !== seen.vendor || s.type !== seen.type || JSON.stringify(s.tags) !== JSON.stringify(seen.tags);
const pricesDiffer = (flat, seen) => flat.length !== seen.length || flat.some((v) => !seen.some((s) => s.id === v.id && s.price === Number(v.price) && s.cap === Number(v.compareAtPrice ?? 0)));

/** Brings everything that changed in Shopify to the website: details, sizes, prices, stock, coupons. */
export function pullChanges() {
  return queue(async () => {
    if (!(await syncEnabled())) return { changed: 0 };
    const settings = await collection("settings").findOne(KEY);
    const { base } = adminConfig();
    if (settings.store && settings.store !== base) {
      // connected to another store: what we remember is about the old one
      for (const s of await collection("shopify_sync").find({})) await saveState(s.productId, { shopifyId: null, seen: null });
      for (const s of await collection("shopify_coupons").find({})) await collection("shopify_coupons").updateOne({ _id: s._id }, { shopifyId: null, seen: null });
      for (const c of await collection("categories").find({})) await collection("categories").updateOne({ _id: c._id }, { shopifyId: null, seen: null, recent: null, removed: false });
      settings.known = null;
      settings.definitions = null;
      locationCache = null;
    }
    const store = await readStore();
    const [products, states] = await Promise.all([collection("products").find({}), allStates()]);
    const log = [];
    const fill = [];
    if (settings.definitions !== FIELDS.length) {
      await ensureDefinitions(admin);
      await saveSettings({ definitions: FIELDS.length });
    }
    const linked = new Set([...states.values()].map((s) => s.shopifyId).filter(Boolean));

    for (const { _id } of products) {
      // read again right before writing, so an edit saved a moment ago isn't undone
      const read = () => Promise.all([collection("products").findOne({ _id }), stateOf(_id)]);
      let [p, state] = await read();
      if (!p) continue;
      const theirs = linkTo(p, store, states);
      if (!theirs) {
        if (state?.seen && state.shopifyId && !(await findProduct({ id: state.shopifyId, handles: [] }))) {
          // deleted in Shopify: it can't be paid for any more, so hide it (nothing is deleted here)
          await saveState(_id, { shopifyId: null, seen: null });
          if (p.isActive !== false) {
            await collection("products").updateOne({ _id }, { isActive: false });
            log.push({ field: `${p.name}: isActive`, from: true, to: false });
          }
        }
        continue;
      }
      linked.add(theirs.id);
      if (!state?.seen || state.seen.updatedAt !== theirs.updatedAt || detailsDiffer(theirs, state.seen) || pricesDiffer(theirs.variants, state.seen.variants)) {
        const full = await findProduct({ id: theirs.id, handles: [] });
        [p, state] = await read();
        if (!full || !p) continue;
        // boxes we have never filled on this product: put the website's details in them once
        if (!state?.seen?.fields && !Object.keys(readFields(full)).length) fill.push([_id, ["details"]]);
        p = await applyChanges(p, full, state, log);
      }
      if (state?.imported && theirs.status === "ACTIVE" && p.isActive === false && sellable(p)) {
        await publishEverywhere(theirs.id);
        p = await collection("products").updateOne({ _id }, { isActive: true });
        await saveState(_id, { imported: false });
        log.push({ field: `${p.name}: isActive`, from: false, to: true });
      }
      const waiting = new Set(Object.keys(state?.stock ?? {}).map(norm)); // our newer number hasn't reached Shopify yet
      const { pairs } = pairVariants(p.variants, theirs.variants);
      const variants = p.variants.map((v) => {
        const match = pairs.get(v);
        if (!match?.inventoryItem?.tracked || waiting.has(norm(v.sku))) return v;
        const stock = Math.max(0, match.inventoryQuantity ?? 0);
        if (stock === v.stock) return v;
        log.push({ field: `${p.name} (${v.label}): stock`, from: v.stock, to: stock });
        return { ...v, stock };
      });
      if (variants.some((v, i) => v !== p.variants[i])) await collection("products").updateOne({ _id }, { variants });
    }

    // Products that appeared in Shopify since the last look are added here, and shown once they can be sold.
    const known = settings.known && new Set(settings.known);
    if (known) {
      for (const s of store) {
        if (known.has(s.id) || linked.has(s.id) || s.status === "ARCHIVED") continue;
        const full = await findProduct({ id: s.id, handles: [] });
        if (!full || (await collection("products").findOne({ slug: full.handle }))) continue;
        const now = snapshot(full);
        const doc = newProduct(now, { brand: full.vendor || undefined, type: full.productType, tags: full.tags });
        doc.variants = doc.variants.map((v) => ({ ...v, stock: Math.max(0, s.variants.find((t) => t.id === v.shopifyVariantId)?.inventoryQuantity ?? 0) }));
        Object.assign(doc, decodeFields(now.fields, Object.keys(now.fields), await comboLinks()));
        doc.isActive = now.status === "ACTIVE" && sellable(doc);
        if (doc.isActive) await publishEverywhere(full.id);
        const item = await collection("products").insertOne(doc);
        await saveState(item._id, { ...CLEAN, shopifyId: full.id, seen: now, imported: !doc.isActive, publish: !doc.isActive, comboTodo: now.fields.combo_items ? "read" : null });
        log.push({ field: item.name, from: undefined, to: doc.isActive ? "added from Shopify" : "added from Shopify, hidden until it is active there with a photo and a price" });
      }
    }
    // combos that were handled before the products in them were known on both sides
    const combos = await comboLinks();
    for (const s of (await allStates()).values()) {
      const p = s.comboTodo && (await collection("products").findOne({ _id: s.productId }));
      if (!p || (s.comboTodo === "send" ? combos.waiting(p) : comboUnknown(s.seen?.fields, combos))) continue;
      if (s.comboTodo === "send") fill.push([p._id, COMBO_KEYS.map((k) => `details:${k}`)]);
      else if (!pendingKeys(new Set(s.parts ?? [])).some((k) => COMBO_KEYS.includes(k))) await collection("products").updateOne({ _id: p._id }, decodeFields(s.seen.fields, COMBO_KEYS, combos));
      await saveState(p._id, { comboTodo: null });
    }
    for (const [_id, parts] of fill) {
      const state = await stateOf(_id);
      await saveState(_id, { status: "waiting", rev: randomUUID(), parts: [...new Set([...(state?.parts ?? []), ...parts])] });
      run(_id); // queued: runs after this
    }
    const links = new Map([...(await allStates()).values()].filter((s) => s.shopifyId && s.seen).map((s) => [s.productId, s.shopifyId]));
    await syncCollections({ admin, check, links, log });
    log.push(...(await pullCoupons()));

    await saveSettings({ store: base, known: store.map((s) => s.id), lastPullAt: new Date().toISOString(), lastPullError: null });
    if (log.length) {
      await audit(SHOPIFY_ACTOR, { action: "sync", resource: "products", changes: log, summary: `${log.length} change${log.length === 1 ? "" : "s"} from Shopify` });
      await refreshSite();
    }
    return { changed: log.length };
  });
}

let pullTimer = null;
/** Pull shortly after a webhook; several arriving together cause one pull. */
export function schedulePull() {
  if (!syncConfigured() || pullTimer) return;
  pullTimer = setTimeout(() => {
    pullTimer = null;
    pullChanges().catch((err) => console.error("[shopify-sync] pull failed:", err.message));
  }, Number(env("SHOPIFY_PULL_DELAY_MS") || 1500));
  pullTimer.unref?.();
}

async function tick() {
  if (!(await syncEnabled())) return;
  for (const s of await collection("shopify_sync").find({})) if (["error", "waiting"].includes(s.status)) await run(s.productId);
  await retryCoupons();
  await pullChanges().catch((err) => saveSettings({ lastPullError: err.message }));
}

export function startSync() {
  if (!syncConfigured()) return;
  const safe = () => tick().catch((err) => console.error("[shopify-sync]", err.message));
  setTimeout(() => syncEnabled().then((on) => on && ensureWebhooks()), 4000).unref();
  setTimeout(safe, 5000).unref();
  setInterval(safe, 5 * 60 * 1000).unref();
}

const hookScopes = (have) => ["hooks-3", ...OPTIONAL_SCOPES.filter((s) => have.has(s))].join(",");

async function subscribe(topic, uri) {
  const r = await admin(
    `mutation syncHook($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) { webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) { userErrors { field message } } }`,
    { topic, sub: { uri, format: "JSON" } }
  );
  check(r.webhookSubscriptionCreate);
}

/**
 * Asks Shopify to notify us the moment something changes. Safe to repeat: only missing
 * notifications are added. Without them everything still arrives with the regular check.
 */
export async function ensureWebhooks() {
  const api = (env("PUBLIC_API_URL") || env("RENDER_EXTERNAL_URL")).replace(/\/+$/, "");
  try {
    if (!api.startsWith("https://")) throw fail(400, "The server doesn't know its own web address. Set PUBLIC_API_URL.");
    const uri = `${api}/api/shopify/webhooks`;
    const topics = ["PRODUCTS_CREATE", "PRODUCTS_UPDATE", "PRODUCTS_DELETE", "INVENTORY_LEVELS_UPDATE", "COLLECTIONS_CREATE", "COLLECTIONS_UPDATE", "COLLECTIONS_DELETE"];
    const have = await grantedScopes();
    if (have.has("read_orders")) topics.push("ORDERS_CREATE", "ORDERS_UPDATED", "ORDERS_PAID", "ORDERS_CANCELLED", "ORDERS_DELETE", "ORDERS_FULFILLED", "ORDERS_PARTIALLY_FULFILLED");
    if (have.has("read_fulfillments")) topics.push("FULFILLMENTS_CREATE", "FULFILLMENTS_UPDATE");
    if (have.has("write_discounts")) topics.push("DISCOUNTS_CREATE", "DISCOUNTS_UPDATE", "DISCOUNTS_DELETE");
    const { webhookSubscriptions } = await admin(`query syncHooks { webhookSubscriptions(first: 100) { nodes { topic uri } } }`);
    let ordersRefused = false;
    for (const topic of topics) {
      if (webhookSubscriptions.nodes.some((w) => w.topic === topic && w.uri === uri)) continue;
      const aboutOrders = /^(ORDERS|FULFILLMENTS)_/.test(topic);
      if (aboutOrders && ordersRefused) continue;
      try {
        await subscribe(topic, uri);
      } catch (err) {
        // Shopify gives apps orders only after "protected customer data access" is approved. The rest works without it.
        if (!aboutOrders || !/protected customer data/i.test(err.message)) throw err;
        ordersRefused = true;
      }
    }
    // while refused, hookScopes stays empty, so it is tried again when the sync page opens
    await saveSettings({ instant: true, instantError: null, ordersRefused, hookScopes: ordersRefused ? null : hookScopes(have) });
  } catch (err) {
    console.error("[shopify-sync] notifications:", err.message);
    await saveSettings({ instant: false, instantError: err.message });
  }
}

// ---------- compare screen ----------

/** The text in front of order numbers in Shopify's settings, and what it should be for the next order. */
async function orderIdFormat() {
  const { shop } = await admin(`query orderIdFormat { shop { orderNumberFormatPrefix orderNumberFormatSuffix } }`);
  const numbers = (await collection("orders").find({ source: "shopify" })).map((o) => Number(/(\d+)$/.exec(o.shopifyNumber ?? "")?.[1]) || 0);
  const next = Math.max(1000, ...numbers) + 1;
  const prefix = orderPrefix(next);
  return { current: shop.orderNumberFormatPrefix, suffix: shop.orderNumberFormatSuffix, prefix, next: prefix + next, ok: shop.orderNumberFormatPrefix === prefix && !shop.orderNumberFormatSuffix, lastNumber: Number("9".repeat(String(next).length)) };
}

/** Both catalogues side by side, plus the state of the connection. Changes nothing. */
export async function compare() {
  const settings = await collection("settings").findOne(KEY);
  const base = { configured: syncConfigured(), enabled: Boolean(settings?.enabled), lastPullAt: settings?.lastPullAt ?? null, lastPullError: settings?.lastPullError ?? null, instant: Boolean(settings?.instant), instantError: settings?.instantError ?? null };
  if (!base.configured) return { ...base, rows: [], onlyInShopify: [], missingScopes: [] };

  const have = await grantedScopes({ fresh: true });
    if (base.enabled && (!base.instant || settings.hookScopes !== hookScopes(have))) {
    await ensureWebhooks(); // e.g. a permission was approved just now
    const again = await collection("settings").findOne(KEY);
    Object.assign(base, { instant: Boolean(again.instant), instantError: again.instantError ?? null });
    settings.ordersRefused = again.ordersRefused;
  }
  base.ordersRefused = Boolean(settings?.ordersRefused);
  base.ordersAutomatic = have.has("read_orders") && !base.ordersRefused;
  const missingScopes = REQUIRED_SCOPES.filter((s) => !have.has(s) && !have.has(s.replace(/^read_/, "write_")));
  if (missingScopes.length) return { ...base, rows: [], onlyInShopify: [], missingScopes };

  base.orderIds = await orderIdFormat().catch(() => null);
  const store = await readStore();
  const [products, states] = await Promise.all([collection("products").find({}), allStates()]);
  const visible = shopifyEnabled() ? await visibleHandles(products.map((p) => p.slug)).catch(() => null) : null;
  const combos = await comboLinks();
  const linked = new Set();
  const rows = products.map((p) => {
    const theirs = linkTo(p, store, states);
    const state = states.get(p._id);
    const row = { id: p._id, name: p.name, slug: p.slug, error: state?.status === "error" ? state.error : null, inShopify: Boolean(theirs), differences: [] };
    if (!theirs) return row;
    linked.add(theirs.id);
    const add = (what, website, shopify) => row.differences.push({ what, website, shopify });
    if (norm(p.name) !== norm(theirs.title)) add("Name", p.name, theirs.title);
    if (p.slug !== theirs.handle) add("Handle", p.slug, theirs.handle);
    if (statusFor(p) !== theirs.status && !state?.imported) add("Status", statusFor(p).toLowerCase(), theirs.status.toLowerCase());
    if (visible && statusFor(p) === "ACTIVE" && !visible.has(p.slug)) add("Can be bought on the website", "yes", "not published to Headless");
    const { pairs, extra } = pairVariants(p.variants, theirs.variants);
    for (const v of p.variants) {
      const t = pairs.get(v);
      if (!t) {
        add(`Size "${v.label}"`, "exists", "missing");
        continue;
      }
      if (norm(v.sku) !== norm(t.sku)) add(`${v.label}: SKU`, v.sku, t.sku || "none");
      if (Number(v.price) !== Number(t.price)) add(`${v.label}: price`, `₹${v.price}`, `₹${Number(t.price)}`);
      const mrp = Number(v.mrp) > Number(v.price) ? Number(v.mrp) : 0;
      const cap = Number(t.compareAtPrice ?? 0) > Number(t.price) ? Number(t.compareAtPrice) : 0;
      if (mrp !== cap) add(`${v.label}: MRP`, mrp ? `₹${mrp}` : "none", cap ? `₹${cap}` : "none");
      if (!t.inventoryItem?.tracked) add(`${v.label}: stock`, v.stock, "not tracked");
      else if (Number(v.stock) !== Math.max(0, t.inventoryQuantity ?? 0)) add(`${v.label}: stock`, v.stock, t.inventoryQuantity);
    }
    if (state?.seen && Object.keys(theirs.fields ?? {}).length) {
      const ours = encodeFields(p, combos);
      const off = FIELDS.filter((f) => !sameValue(ours[f.key], theirs.fields[f.key]) && !(ours[f.key] === "false" && !theirs.fields[f.key]));
      if (off.length) add("Details", off.map((f) => f.name).join(", "), "different");
    }
    for (const t of extra) add(`Size "${t.title}"`, "missing", "exists");
    return row;
  });
  const onlyInShopify = store.filter((s) => !linked.has(s.id) && s.status !== "ARCHIVED").map((s) => ({ title: s.title, handle: s.handle, status: s.status.toLowerCase() }));
  return { ...base, rows, onlyInShopify, missingScopes };
}

/** Admin pressed "Use Shopify": copy prices, stock and details for one product to the website. */
export function pullProduct(productId, req) {
  return queue(async () => {
    const p = await collection("products").findOne({ _id: productId });
    if (!p) throw fail(404, "Not found");
    const theirs = linkTo(p, await readStore(), await allStates());
    if (!theirs) throw fail(404, "This product isn't in Shopify yet.");
    const { pairs } = pairVariants(p.variants, theirs.variants);
    const variants = p.variants.map((v) => {
      const t = pairs.get(v);
      if (!t) return v;
      const price = Number(t.price);
      return { ...v, price, mrp: Math.max(price, Number(t.compareAtPrice ?? 0)), stock: t.inventoryItem?.tracked ? Math.max(0, t.inventoryQuantity ?? 0) : v.stock };
    });
    const keys = Object.keys(theirs.fields ?? {});
    const set = { variants, ...(keys.length && decodeFields(theirs.fields, FIELDS.map((f) => f.key), await comboLinks())) };
    const item = await collection("products").updateOne({ _id: p._id }, set);
    await saveState(p._id, { ...CLEAN, shopifyId: theirs.id });
    const changes = diff(Object.fromEntries(Object.keys(set).map((k) => [k, p[k]])), set);
    if (changes.length) await audit(req, { action: "sync", resource: "products", target: { id: p._id, label: p.name }, changes, summary: `copied prices, stock and details of "${p.name}" from Shopify` });
    return item;
  });
}

export async function setSyncEnabled(enabled) {
  if (enabled && !syncConfigured()) throw fail(400, "Add the Shopify app's client ID and secret on the server first.");
  if (enabled && !(await syncEnabled())) {
    // start fresh: what changed while it was off is shown as differences, not applied by surprise
    for (const name of ["shopify_sync", "shopify_coupons"]) {
      for (const s of await collection(name).find({})) await collection(name).updateOne({ _id: s._id }, { seen: null });
    }
    for (const c of await collection("categories").find({})) await collection("categories").updateOne({ _id: c._id }, { seen: null, recent: null });
    await saveSettings({ known: null });
  }
  await saveSettings({ enabled });
  if (enabled) {
    schedulePull();
    await ensureWebhooks();
  }
}
