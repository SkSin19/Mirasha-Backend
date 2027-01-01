import { pipeline } from "node:stream";
import { Router } from "express";
import { collection } from "../store/index.js";
import { findUpload } from "../uploads.js";
import { publicReviews } from "../reviews.js";
import { shopPolicies } from "../shopify.js";

const router = Router();

const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0);

// Settings that are safe to expose publicly.
const PUBLIC_SETTINGS = ["siteName", "domain", "whatsappNumber", "whatsappMessage", "instagramUrl", "supportEmail", "supportPhone", "freeShippingAbove", "shippingFee", "businessName", "businessAddress", "gstin", "fssai", "grievanceOfficer", "foundedYear", "founderName", "supportHours", "dispatchNote", "deliveryNote", "returnNote", "damageWindow", "googleAnalyticsId", "googleBusinessUrl", "googleVerification", "bingVerification"];

router.get("/settings", async (_req, res) => {
  const s = (await collection("settings").findOne({ key: "site" })) ?? {};
  const settings = Object.fromEntries(PUBLIC_SETTINGS.map((k) => [k, s[k]]));
  settings.popup = await publicPopup(s.popup);
  res.json({ settings });
});

/** The home page popup, ready to show; null when it's off or its coupon can't be used any more. */
async function publicPopup(p) {
  if (!p?.active || !p.title) return null;
  const code = String(p.code ?? "").trim().toUpperCase();
  if (code) {
    const coupon = await collection("coupons").findOne({ code });
    if (!coupon?.active) return null;
  }
  const { eyebrow, title, text, image, button, link, delay, repeat } = p;
  return { eyebrow, title, text, image, button, link, code, delay: Math.min(60, Math.max(0, Number(delay ?? 3))), repeat: repeat || "daily" };
}

/** Policies written in Shopify (Settings -> Policies). Missing ones use the website's own text. */
router.get("/policies", async (_req, res) => {
  res.json({ policies: await shopPolicies() });
});

router.get("/products/:slug/reviews", async (req, res) => {
  res.json({ reviews: await publicReviews(req.params.slug) });
});

router.get("/offers", async (_req, res) => {
  const offers = (await collection("offers").find({ active: true })).sort(byOrder);
  res.json({ offers });
});

router.get("/testimonials", async (_req, res) => {
  res.json({ testimonials: (await collection("testimonials").find({ active: true })).sort(byOrder) });
});

router.get("/videos", async (_req, res) => {
  res.json({ videos: (await collection("videos").find({ active: true })).sort(byOrder) });
});

router.get("/posts", async (_req, res) => {
  const posts = (await collection("posts").find({ published: true })).sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1));
  // list view doesn't need the full article body
  res.json({ posts: posts.map(({ sections, ...p }) => p) });
});

router.get("/posts/:slug", async (req, res) => {
  const post = await collection("posts").findOne({ slug: req.params.slug });
  if (!post || !post.published) return res.status(404).json({ error: "Post not found" });
  res.json({ post });
});

// Site text edited inline by admins: { key: value } overrides of the storefront's defaults.
router.get("/page-content", async (_req, res) => {
  const docs = await collection("page_content").find({});
  res.json({ content: Object.fromEntries(docs.map((d) => [d.key, d.value])) });
});

// Uploaded images/videos, with Range support so videos can seek and resume.
router.get("/uploads/:id", async (req, res) => {
  const file = await findUpload(req.params.id.replace(/\.(jpe?g|png|webp|gif|avif)$/, "")); // Shopify needs a file extension
  if (!file) return res.status(404).json({ error: "Not found" });
  res.set({ "Content-Type": file.contentType, "Accept-Ranges": "bytes", "Cache-Control": "public, max-age=31536000, immutable" });
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  let start = 0;
  let end = file.size - 1;
  if (range) {
    start = range[1] ? Number(range[1]) : Math.max(0, file.size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), file.size - 1) : file.size - 1;
    if (start >= file.size || start > end) return res.status(416).set("Content-Range", `bytes */${file.size}`).end();
    res.status(206).set("Content-Range", `bytes ${start}-${end}/${file.size}`);
  }
  res.set("Content-Length", String(end - start + 1));
  // closes the file as well when the visitor leaves before the end
  pipeline(file.open(start, end), res, () => {});
});

export default router;
