// What a signed-in customer sees and does on the account page: orders, requests, reviews.
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { randomUUID } from "node:crypto";
import { collection } from "../store/index.js";
import { requireUser } from "../auth.js";
import { publicOrder, REQUEST_TYPES } from "../orders.js";

const router = Router();
const fail = (status, message) => Object.assign(new Error(message), { status });
const writeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { error: "Too many requests - try again in a few minutes." } });

router.use("/account", requireUser);

router.get("/account/orders", async (req, res) => {
  const [orders, products] = await Promise.all([collection("orders").find({ userId: req.user._id }, { sort: { createdAt: -1 } }), collection("products").find({})]);
  res.json({ orders: await Promise.all(orders.map((o) => publicOrder(o, products))) });
});

router.get("/account/orders/:id", async (req, res) => {
  const order = await collection("orders").findOne({ _id: req.params.id, userId: req.user._id });
  if (!order) throw fail(404, "We couldn't find this order.");
  res.json({ order: await publicOrder(order, await collection("products").find({})) });
});

/** Cancel / return / help. The shop team answers it in the admin panel; refunds are made in Shopify. */
router.post("/account/orders/:id/requests", writeLimiter, async (req, res) => {
  const order = await collection("orders").findOne({ _id: req.params.id, userId: req.user._id });
  if (!order) throw fail(404, "We couldn't find this order.");
  const type = String(req.body?.type ?? "");
  if (!Object.hasOwn(REQUEST_TYPES, type)) throw fail(400, "Unknown request");
  if (!REQUEST_TYPES[type](order)) throw fail(409, type === "cancel" ? "This order can't be cancelled any more. You can ask for a return once it arrives." : "This order can't be returned yet.");
  if ((order.requests ?? []).some((r) => r.type === type && r.status === "open")) throw fail(409, "You've already sent this request. We'll get back to you soon.");
  const request = { id: randomUUID(), type, reason: String(req.body?.reason ?? "").trim().slice(0, 120), message: String(req.body?.message ?? "").trim().slice(0, 1000), status: "open", at: new Date().toISOString() };
  if (type === "help" && !request.message) throw fail(400, "Please tell us what you need help with.");
  const updated = await collection("orders").updateOne({ _id: order._id }, { requests: [...(order.requests ?? []), request] });
  res.status(201).json({ order: await publicOrder(updated, await collection("products").find({})) });
});

// ---------- reviews ----------

router.get("/account/reviews", async (req, res) => {
  const reviews = await collection("reviews").find({ userId: req.user._id });
  res.json({ reviews: reviews.map(({ slug, rating, title, text, status }) => ({ slug, rating, title, text, status })) });
});

/** Only for products this customer has bought. Shown on the site after an admin approves it. */
router.post("/account/reviews", writeLimiter, async (req, res) => {
  const slug = String(req.body?.slug ?? "");
  const rating = Math.round(Number(req.body?.rating));
  const text = String(req.body?.text ?? "").trim().slice(0, 2000);
  if (!(rating >= 1 && rating <= 5)) throw fail(400, "Please choose 1 to 5 stars.");
  if (text.length < 5) throw fail(400, "Please write a few words about the product.");
  const orders = await collection("orders").find({ userId: req.user._id });
  if (!orders.some((o) => ["paid", "processing", "shipped", "delivered"].includes(o.status) && o.items.some((i) => i.slug === slug))) throw fail(403, "Only customers who bought this product can review it.");
  const product = await collection("products").findOne({ slug });
  if (!product) throw fail(404, "Product not found");
  const doc = { slug, product: product.name, userId: req.user._id, name: req.user.name.split(" ")[0], rating, title: String(req.body?.title ?? "").trim().slice(0, 120), text, status: "waiting", at: new Date().toISOString() };
  const existing = await collection("reviews").findOne({ userId: req.user._id, slug });
  if (existing) await collection("reviews").updateOne({ _id: existing._id }, doc);
  else await collection("reviews").insertOne(doc);
  if (existing?.status === "approved") await updateRating(slug);
  res.status(201).json({ ok: true });
});

/** A product's stars come only from approved customer reviews. */
export async function updateRating(slug) {
  const list = await collection("reviews").find({ slug, status: "approved" });
  const rating = list.length ? Math.round((list.reduce((s, r) => s + r.rating, 0) / list.length) * 10) / 10 : 0;
  await collection("products").updateOne({ slug }, { rating, reviewCount: list.length });
}

export default router;
