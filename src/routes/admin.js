import express, { Router } from "express";
import { collection, storeKind } from "../store/index.js";
import { publicUser, requireAdmin } from "../auth.js";
import { syncProducts } from "../store/seed.js";
import { invalidateIndex } from "../ai/retriever.js";
import { audit, diff, labelOf } from "../audit.js";
import { ALLOWED_TYPES, looksLike, saveUpload } from "../uploads.js";
import { refreshSite } from "../site-refresh.js";
import { compareCoupons, couponDeleted, couponSaved, pushCoupon } from "../shopify-coupons.js";
import { REVENUE_STATUSES, shopStats } from "../stats.js";
import { deleteReview, setReviewStatus } from "../reviews.js";
import { compare, keepCurrent, noteEdit, pullChanges, pullProduct, pushAll, pushDelete, pushEdit, pushNew, schedulePull, setSyncEnabled, syncEnabled } from "../shopify-sync.js";
import { checked, clean, text } from "../validate.js";
import { visitReport } from "../visits.js";
import { perVisitor } from "../limits.js";
import { listChats, openChat, replyAs, setHuman } from "../whatsapp.js";

// Everything here is behind requireAdmin (session + allow-listed email). Non-admins get 404s.
const router = Router();
router.use("/admin", requireAdmin);

const fail = (status, message) => Object.assign(new Error(message), { status });
const strip = ({ _id, createdAt, updatedAt, ...rest }) => rest;
const pick = (doc, keys) => Object.fromEntries(keys.map((k) => [k, doc?.[k]]));

const ORDER_STATUSES = ["pending_payment", "paid", "processing", "shipped", "delivered", "cancelled", "refunded"];

// ---------- dashboard ----------

// Any saved change shows on the website right away, instead of when its page cache runs out.
// This has to stay above the routes: it only sees requests for routes that come after it.
router.use("/admin", (req, res, next) => {
  if (req.method !== "GET" && !/^\/(orders|users|subscribers|whatsapp)\b/.test(req.path)) res.on("finish", () => res.statusCode < 400 && refreshSite());
  next();
});

router.get("/admin/stats", async (_req, res) => {
  res.json({ store: storeKind(), ...(await shopStats()) });
});

router.get("/admin/report", async (req, res) => {
  res.json(await visitReport(Number(req.query.days)));
});

// ---------- orders ----------

router.get("/admin/orders", async (req, res) => {
  const [status, q] = [text(req.query.status, 40), text(req.query.q, 200)];
  const needle = q.toLowerCase();
  const orders = (await collection("orders").find(status ? { status } : {}, { sort: { createdAt: -1 } })).filter(
    (o) => !needle || [o.orderNumber, o.shopifyNumber, o.customer?.name, o.customer?.email, o.customer?.phone].some((s) => s?.toLowerCase().includes(needle))
  );
  res.json({ orders, statuses: ORDER_STATUSES });
});

router.patch("/admin/orders/:id", async (req, res) => {
  const order = await collection("orders").findOne({ _id: req.params.id });
  if (!order) throw fail(404, "Order not found");
  const set = {};
  if (req.body?.status) {
    if (!ORDER_STATUSES.includes(req.body.status)) throw fail(400, "Unknown status");
    if (order.source === "shopify" && !(req.body.status === "delivered" && order.status === "shipped")) throw fail(400, "This order's status comes from Shopify. Here you can only mark a shipped order as delivered.");
    set.status = req.body.status;
    set.timeline = [...(order.timeline ?? []), { status: req.body.status, at: new Date().toISOString(), by: req.user.email }];
  }
  // answer to a customer's report or question
  if (req.body?.request) {
    const { id, status, reply } = req.body.request;
    if (!["open", "accepted", "declined", "done"].includes(status)) throw fail(400, "Unknown answer");
    if (!(order.requests ?? []).some((r) => r.id === id)) throw fail(404, "Request not found");
    set.requests = order.requests.map((r) => (r.id === id ? { ...r, status, reply: text(reply, 1000), answeredBy: req.user.email, answeredAt: new Date().toISOString() } : r));
  }
  if (typeof req.body?.trackingNumber === "string") set.trackingNumber = text(req.body.trackingNumber, 100);
  if (typeof req.body?.note === "string") set.adminNote = text(req.body.note, 5000);
  const updated = await collection("orders").updateOne({ _id: order._id }, set);
  const { timeline, ...logged } = set;
  await audit(req, { action: "update", resource: "orders", target: { id: order._id, label: order.orderNumber }, changes: diff(pick(order, Object.keys(logged)), logged) });
  res.json({ order: updated });
});

// ---------- product reviews written by customers ----------

router.get("/admin/reviews", async (_req, res) => {
  res.json({ items: await collection("reviews").find({}, { sort: { at: -1 } }) });
});

router.patch("/admin/reviews/:id", async (req, res) => {
  const status = String(req.body?.status);
  if (!["approved", "hidden"].includes(status)) throw fail(400, "Unknown status");
  const review = await setReviewStatus(req.params.id, status);
  await audit(req, { action: "update", resource: "reviews", target: { id: review._id, label: review.product }, summary: `${status === "approved" ? "showed" : "hid"} a review of "${review.product}"` });
  res.json({ review });
});

router.delete("/admin/reviews/:id", async (req, res) => {
  const review = await deleteReview(req.params.id);
  // the log keeps what was removed
  await audit(req, { action: "delete", resource: "reviews", target: { id: review._id, label: review.product }, summary: `deleted ${review.name}'s ${review.rating}-star review of "${review.product}"${review.text ? `: "${review.text.slice(0, 200)}"` : ""}` });
  res.json({ ok: true });
});

// ---------- customers ----------

router.get("/admin/users", async (_req, res) => {
  const [users, orders] = await Promise.all([collection("users").find({}, { sort: { createdAt: -1 } }), collection("orders").find({})]);
  res.json({
    users: users.map((u) => {
      const theirs = orders.filter((o) => o.userId === u._id);
      return { ...publicUser(u), orders: theirs.length, spent: theirs.filter((o) => REVENUE_STATUSES.has(o.status)).reduce((s, o) => s + o.total, 0) };
    }),
  });
});

router.patch("/admin/users/:id", async (req, res) => {
  if (typeof req.body?.blocked !== "boolean") throw fail(400, "Expected { blocked: true or false }");
  if (req.params.id === req.user._id) throw fail(400, "You can't block your own account");
  const before = await collection("users").findOne({ _id: req.params.id });
  const user = await collection("users").updateOne({ _id: req.params.id }, { blocked: Boolean(req.body?.blocked) });
  if (!user) throw fail(404, "User not found");
  await audit(req, { action: user.blocked ? "block" : "unblock", resource: "users", target: { id: user._id, label: user.email }, changes: diff({ blocked: before?.blocked }, { blocked: user.blocked }) });
  res.json({ user: publicUser(user) });
});

// ---------- settings ----------

router.get("/admin/settings", async (_req, res) => {
  res.json({ settings: await collection("settings").findOne({ key: "site" }) });
});

router.put("/admin/settings", async (req, res) => {
  const before = await collection("settings").findOne({ key: "site" });
  const set = checked("settings", req.body, before);
  const settings = await collection("settings").updateOne({ key: "site" }, set);
  await audit(req, { action: "update", resource: "settings", target: { id: "site", label: "Site settings" }, changes: diff(pick(before, Object.keys(set)), set) });
  res.json({ settings });
});

router.post("/admin/products/sync", async (req, res) => {
  const linked = await syncEnabled();
  const before = new Map((await collection("products").find({})).map((p) => [p._id, p]));
  const result = await syncProducts();
  invalidateIndex();
  if (linked) {
    // the bundled file knows nothing about sales, so keep real stock; then send the rest to Shopify
    for (const p of await collection("products").find({})) {
      const old = before.get(p._id);
      if (!old) {
        pushNew(p);
        continue;
      }
      const stock = new Map(old.variants.map((v) => [v.sku, v.stock]));
      const variants = p.variants.map((v) => (stock.has(v.sku) ? { ...v, stock: stock.get(v.sku) } : v));
      const edited = await noteEdit(old, { ...p, variants });
      await collection("products").updateOne({ _id: p._id }, { variants });
      if (edited) pushEdit(p._id);
    }
  }
  await audit(req, { action: "sync", resource: "products", summary: `synced catalogue from products.js (${result.created} created, ${result.updated} updated)` });
  res.json(result);
});

// ---------- Shopify catalogue sync ----------

router.get("/admin/shopify/compare", async (_req, res) => {
  const products = await compare();
  const ready = products.configured && !products.missingScopes.length;
  res.json({ ...products, coupons: ready ? await compareCoupons() : null });
});

router.post("/admin/shopify/coupons/:id/push", async (req, res) => {
  const coupon = await collection("coupons").findOne({ _id: req.params.id });
  if (!coupon) throw fail(404, "Not found");
  const result = await pushCoupon(coupon);
  if (!result.ok) throw fail(502, result.error);
  await audit(req, { action: "sync", resource: "coupons", target: { id: coupon._id, label: coupon.code }, summary: `sent coupon "${coupon.code}" to Shopify` });
  res.json(result);
});

router.put("/admin/shopify/sync", async (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  await setSyncEnabled(enabled);
  await audit(req, { action: "update", resource: "settings", target: { id: "shopify_sync", label: "Shopify sync" }, summary: `turned the Shopify sync ${enabled ? "on" : "off"}` });
  res.json({ enabled });
});

router.post("/admin/shopify/pull", async (_req, res) => {
  if (!(await syncEnabled())) throw fail(400, "Turn the sync on first.");
  res.json(await pullChanges());
});

router.post("/admin/shopify/products/:id/push", async (req, res) => {
  const p = await collection("products").findOne({ _id: req.params.id });
  if (!p) throw fail(404, "Not found");
  const result = await pushAll(p);
  if (!result.ok) throw fail(502, result.error);
  await audit(req, { action: "sync", resource: "products", target: { id: p._id, label: p.name }, summary: `sent "${p.name}" to Shopify` });
  res.json(result);
});

router.post("/admin/shopify/products/:id/pull", async (req, res) => {
  const item = await pullProduct(req.params.id, req);
  invalidateIndex();
  res.json({ item });
});

// ---------- AI assistant usage ----------

// Claude Haiku 5.5 list prices, USD per million tokens (cache reads ~0.1×, cache writes ~1.25× input).
const PRICE = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
const USD_TO_INR = 84; // rough conversion for the dashboard

router.get("/admin/chat-logs", async (_req, res) => {
  const logs = await collection("chat_logs").find({}, { sort: { createdAt: -1 } });
  const cost = (u = {}) =>
    ((u.input_tokens ?? 0) * PRICE.input + (u.output_tokens ?? 0) * PRICE.output + (u.cache_read_input_tokens ?? 0) * PRICE.cacheRead + (u.cache_creation_input_tokens ?? 0) * PRICE.cacheWrite) / 1e6;
  const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString();
  const recent = logs.filter((l) => l.createdAt >= monthAgo);
  const usd = recent.reduce((s, l) => s + cost(l.usage), 0);
  res.json({
    last30Days: { conversations: recent.length, estimatedUsd: Number(usd.toFixed(4)), estimatedInr: Math.round(usd * USD_TO_INR) },
    logs: logs.slice(0, 200).map((l) => ({ ...l, estimatedInr: Number((cost(l.usage) * USD_TO_INR).toFixed(3)) })),
  });
});

// ---------- WhatsApp chats ----------

router.get("/admin/whatsapp", async (_req, res) => {
  res.json(await listChats());
});

router.get("/admin/whatsapp/:phone", async (req, res) => {
  res.json({ chat: await openChat(req.params.phone) });
});

router.post("/admin/whatsapp/:phone/reply", perVisitor(60, 5), async (req, res) => {
  const chat = await replyAs(req.user, req.params.phone, req.body?.text);
  await audit(req, { action: "reply", resource: "whatsapp", target: { id: chat.phone, label: chat.name || `+${chat.phone}` }, summary: `answered ${chat.name || `+${chat.phone}`} on WhatsApp` });
  res.json({ chat });
});

router.patch("/admin/whatsapp/:phone", async (req, res) => {
  if (typeof req.body?.human !== "boolean") throw fail(400, "Expected { human: true or false }");
  res.json({ chat: await setHuman(req.params.phone, req.body.human) });
});

// ---------- newsletter subscribers (sign-ups from the home page) ----------

router.get("/admin/subscribers", async (_req, res) => {
  res.json({ items: await collection("subscribers").find({}, { sort: { subscribedAt: -1 } }) });
});

router.delete("/admin/subscribers/:id", async (req, res) => {
  const before = await collection("subscribers").findOne({ _id: req.params.id });
  if (!before || !(await collection("subscribers").deleteOne({ _id: req.params.id }))) throw fail(404, "Not found");
  await audit(req, { action: "delete", resource: "subscribers", target: { id: before._id, label: before.email }, changes: diff(before, {}) });
  res.json({ ok: true });
});

// ---------- generic CRUD for content collections ----------

const INDEXED = new Set(["products", "posts", "knowledge"]); // changes refresh the assistant's search index

const RESOURCES = {
  products: { unique: "slug", required: ["slug", "name", "category", "variants"] },
  offers: { required: ["title"] },
  categories: { unique: "slug", required: ["slug", "name"] },
  coupons: { unique: "code", required: ["code", "type", "value"], normalize: (d) => (d.code ? { ...d, code: String(d.code).toUpperCase().trim() } : d) },
  posts: { unique: "slug", required: ["slug", "title"] },
  testimonials: { required: ["name", "quote"] },
  videos: { required: ["url"] },
  knowledge: { required: ["title", "body"] },
};

for (const [name, { unique, required, normalize = (d) => d }] of Object.entries(RESOURCES)) {
  router.get(`/admin/${name}`, async (_req, res) => {
    res.json({ items: await collection(name).find({}, { sort: { createdAt: -1 } }) });
  });

  router.post(`/admin/${name}`, async (req, res) => {
    const doc = normalize(checked(name, strip(req.body ?? {})));
    const missing = required.filter((f) => doc[f] === undefined || doc[f] === "");
    if (missing.length) throw fail(400, `Missing: ${missing.join(", ")}`);
    if (unique && (await collection(name).findOne({ [unique]: doc[unique] }))) throw fail(409, `${unique} "${doc[unique]}" already exists`);
    const item = await collection(name).insertOne(doc);
    if (INDEXED.has(name)) invalidateIndex();
    if (name === "categories") schedulePull();
    await audit(req, { action: "create", resource: name, target: { id: item._id, label: labelOf(item) }, changes: diff({}, item) });
    const shopify = name === "products" ? await pushNew(item).finally(schedulePull) : name === "coupons" ? await couponSaved(item) : null;
    res.status(201).json({ item, ...(shopify && { shopify }) });
  });

  router.put(`/admin/${name}/:id`, async (req, res) => {
    // sizes as they were when the editor opened (baseStock: sent by older versions of the site)
    const { baseVariants, baseStock, ...body } = req.body ?? {};
    const before = await collection(name).findOne({ _id: req.params.id });
    if (!before) throw fail(404, "Not found");
    const doc = normalize(checked(name, strip(body), before));
    if (unique && doc[unique]) {
      const clash = await collection(name).findOne({ [unique]: doc[unique] });
      if (clash && clash._id !== req.params.id) throw fail(409, `${unique} "${doc[unique]}" already exists`);
    }
    let edited = false;
    if (name === "products") {
      if (doc.variants) doc.variants = keepCurrent(doc.variants, before, baseVariants ?? (baseStock && Object.fromEntries(Object.entries(baseStock).map(([sku, stock]) => [sku, { stock }]))));
      edited = await noteEdit(before, { ...before, ...doc });
    }
    const item = await collection(name).updateOne({ _id: req.params.id }, doc);
    if (INDEXED.has(name)) invalidateIndex();
    // categories and the home screen are collections in Shopify
    if (name === "categories" || (name === "products" && ["category", "collections", "onHome", "isBestseller"].some((k) => k in doc))) schedulePull();
    const changes = diff(pick(before, Object.keys(doc)), doc);
    if (changes.length) await audit(req, { action: "update", resource: name, target: { id: item._id, label: labelOf(item) }, changes });
    const shopify = edited ? await pushEdit(item._id) : name === "coupons" ? await couponSaved(item, before) : null;
    res.json({ item, ...(shopify && { shopify }) });
  });

  router.delete(`/admin/${name}/:id`, async (req, res) => {
    const before = await collection(name).findOne({ _id: req.params.id });
    if (name === "categories" && before?.shopifyId && !before.removed) throw fail(400, "Delete this collection in Shopify (Products -> Collections); it then disappears here too.");
    if (!before || !(await collection(name).deleteOne({ _id: req.params.id }))) throw fail(404, "Not found");
    if (INDEXED.has(name)) invalidateIndex();
    await audit(req, { action: "delete", resource: name, target: { id: before._id, label: labelOf(before) }, changes: diff(before, {}) });
    const shopify = name === "products" ? await pushDelete(before) : name === "coupons" ? await couponDeleted(before) : null;
    res.json({ ok: true, ...(shopify && { shopify }) });
  });
}

// ---------- inline page content (site text edited on the storefront) ----------

const categoryText = (key) => /^category\.([\w-]+)\.(name|description)$/.exec(key) ?? [];

// One document per text key, e.g. { key: "home.stats.0.value", value: "2.4 lakh+" }.
router.put("/admin/page-content", async (req, res) => {
  const changes = req.body?.changes;
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw fail(400, "Expected { changes: { key: value } }");
  const col = collection("page_content");
  const logged = [];
  for (const [key, value] of Object.entries(changes)) {
    const part = categoryText(key)[2];
    if (part && typeof value === "string") checked("categories", { [part]: value }, {}); // the same rules as in the panel
  }
  for (const [key, value] of Object.entries(changes).slice(0, 500)) {
    if (!/^[\w.-]{1,120}$/.test(key)) throw fail(400, `Bad key: ${key}`);
    const existing = await col.findOne({ key });
    if (value === null) {
      if (existing) {
        await col.deleteOne({ key });
        logged.push({ field: key, from: existing.value, to: "(reset to default)" });
      }
      continue;
    }
    if (typeof value !== "string") throw fail(400, `${key}: expected text`);
    if (value.length > 20000) throw fail(400, `${key} is too long`);
    if (existing) {
      if (JSON.stringify(existing.value) === JSON.stringify(value)) continue;
      await col.updateOne({ key }, { value, updatedBy: req.user.email });
    } else {
      await col.insertOne({ key, value, updatedBy: req.user.email });
    }
    logged.push({ field: key, from: existing?.value ?? "(default)", to: value });
  }
  if (logged.length) {
    await audit(req, { action: "update", resource: "page-content", target: { label: "Site text" }, changes: diff(Object.fromEntries(logged.map((c) => [c.field, c.from])), Object.fromEntries(logged.map((c) => [c.field, c.to]))), summary: `edited ${logged.length} text item${logged.length === 1 ? "" : "s"} on the site` });
  }
  // a category's name or description typed on the page is the category's own, so Shopify gets it too
  for (const { field, to } of logged) {
    const [, slug, part] = categoryText(field);
    if (!slug || typeof changes[field] !== "string") continue;
    await collection("categories").updateOne({ slug }, { [part]: to });
    await col.deleteOne({ key: field });
    schedulePull();
  }
  const all = await col.find({});
  res.json({ content: Object.fromEntries(all.map((d) => [d.key, d.value])), changed: logged.length });
});

// ---------- uploads (images / videos) ----------

/** The original name, only for the log: without folders and odd characters. */
function fileName(header) {
  let name = String(header ?? "");
  try {
    name = decodeURIComponent(name);
  } catch {} // not encoded: take it as it is
  return clean(name).split(/[\\/]/).pop().replace(/[<>:"|?*]/g, "").trim().slice(0, 200) || "upload";
}

// Raw body upload: Content-Type is the file type, X-Filename the original name.
router.post("/admin/uploads", perVisitor(100, 15), express.raw({ type: () => true, limit: "80mb" }), async (req, res) => {
  const contentType = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (!ALLOWED_TYPES.has(contentType)) throw fail(415, "Only JPG, PNG, WebP, GIF, AVIF images and MP4/WebM/MOV videos can be uploaded");
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw fail(400, "Empty file");
  const filename = fileName(req.headers["x-filename"]);
  if (!looksLike(req.body, contentType)) throw fail(415, "This file isn't what its name says. Please choose another one.");
  const saved = await saveUpload(req.body, { contentType, filename, uploadedBy: req.user.email });
  await audit(req, { action: "upload", resource: "uploads", target: { id: saved.id, label: filename }, summary: `uploaded ${contentType.startsWith("video") ? "video" : "image"} "${filename}" (${(req.body.length / 1048576).toFixed(1)} MB)` });
  res.status(201).json(saved);
});

// ---------- activity log ----------

router.get("/admin/audit-logs", async (req, res) => {
  const [admin, resource, needle] = [text(req.query.admin, 254), text(req.query.resource, 60), text(req.query.q, 200).toLowerCase()];
  const logs = (await collection("audit_logs").find({}, { sort: { at: -1 } })).filter(
    (l) =>
      (!admin || l.admin?.email === admin) &&
      (!resource || l.resource === resource) &&
      (!needle || [l.summary, l.targetLabel, l.admin?.email, ...(l.changes ?? []).map((c) => c.field)].some((s) => String(s ?? "").toLowerCase().includes(needle)))
  );
  const limit = Math.min(Math.max(1, Math.floor(Number(req.query.limit)) || 300), 1000);
  res.json({
    logs: logs.slice(0, limit),
    total: logs.length,
    admins: [...new Set((await collection("audit_logs").find({})).map((l) => l.admin?.email).filter(Boolean))],
  });
});

export default router;
