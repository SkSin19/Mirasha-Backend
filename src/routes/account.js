// What a signed-in customer sees and does on the account page: orders, requests, reviews.
import express, { Router } from "express";
import rateLimit from "express-rate-limit";
import { randomUUID } from "node:crypto";
import { collection } from "../store/index.js";
import { requireUser } from "../auth.js";
import { text } from "../validate.js";
import { queue } from "../turn.js";
import { publicOrder, REQUEST_TYPES } from "../orders.js";
import { boughtBy, isPublic, photoType, publicReview, savePhoto, saveReview } from "../reviews.js";

const router = Router();
const fail = (status, message) => Object.assign(new Error(message), { status });
const limiter = (limit) => rateLimit({ windowMs: 15 * 60 * 1000, limit, standardHeaders: true, legacyHeaders: false, message: { error: "Too many requests - try again in a few minutes." } });
const writeLimiter = limiter(20);
const photoLimiter = limiter(40);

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

const oneByOne = queue();

/** A damaged, faulty or wrong item ("return"), or a question ("help"). The shop team answers it in the admin panel; refunds are made in Shopify. */
router.post("/account/orders/:id/requests", writeLimiter, async (req, res) => {
  const updated = await oneByOne(() => addRequest(req));
  res.status(201).json({ order: await publicOrder(updated, await collection("products").find({})) });
});

async function addRequest(req) {
  const order = await collection("orders").findOne({ _id: req.params.id, userId: req.user._id });
  if (!order) throw fail(404, "We couldn't find this order.");
  const type = String(req.body?.type ?? "");
  if (type === "cancel") throw fail(409, "An order can't be cancelled once it is placed.");
  if (!Object.hasOwn(REQUEST_TYPES, type)) throw fail(400, "Unknown request");
  if (!REQUEST_TYPES[type](order)) throw fail(409, "You can report a damaged or wrong item once the order is on its way.");
  if ((order.requests ?? []).some((r) => r.type === type && r.status === "open")) throw fail(409, "You've already sent this request. We'll get back to you soon.");
  const request = { id: randomUUID(), type, reason: text(req.body?.reason, 120), message: text(req.body?.message, 1000), status: "open", at: new Date().toISOString() };
  if (type === "help" && !request.message) throw fail(400, "Please tell us what you need help with.");
  return collection("orders").updateOne({ _id: order._id }, { requests: [...(order.requests ?? []), request] });
}

// ---------- reviews ----------

/** Their own reviews, and what they may review. */
router.get("/account/reviews", async (req, res) => {
  const reviews = await collection("reviews").find({ userId: req.user._id });
  res.json({ reviews: reviews.map((r) => ({ ...publicReview(r), slug: r.slug, hidden: !isPublic(r) })), bought: [...(await boughtBy(req.user._id))] });
});

/** One photo for a review: the raw image as the request body. */
router.post("/account/review-photos", photoLimiter, express.raw({ type: () => true, limit: "6mb" }), async (req, res) => {
  const type = Buffer.isBuffer(req.body) ? photoType(req.body) : null;
  if (!type) throw fail(415, "Please add a JPG, PNG or WebP photo.");
  if (!(await boughtBy(req.user._id)).size) throw fail(403, "Only customers who bought a product can add photos.");
  res.status(201).json({ url: await savePhoto(req.user, req.body, type) });
});

/** Only for products this customer has bought; writing again replaces the earlier review. */
router.post("/account/reviews", writeLimiter, async (req, res) => {
  const review = await saveReview(req.user, req.body);
  res.status(201).json({ review: { ...publicReview(review), slug: review.slug, hidden: !isPublic(review) } });
});

export default router;
