import { Router } from "express";
import { collection } from "../store/index.js";
import { findUpload } from "../uploads.js";
import { shopifyStoreUrl } from "../shopify.js";

const router = Router();

const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0);

// Settings that are safe to expose publicly.
const PUBLIC_SETTINGS = ["siteName", "domain", "whatsappNumber", "whatsappMessage", "instagramUrl", "shopifyUrl", "supportEmail", "supportPhone", "freeShippingAbove", "shippingFee"];

router.get("/settings", async (_req, res) => {
  const s = (await collection("settings").findOne({ key: "site" })) ?? {};
  const settings = Object.fromEntries(PUBLIC_SETTINGS.map((k) => [k, s[k]]));
  settings.shopifyUrl = shopifyStoreUrl(s.shopifyUrl); // never the old placeholder store
  res.json({ settings });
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
  const stream = file.open(start, end);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
});

export default router;
