// Tells search engines that take such notices (Bing, which ChatGPT search also uses, Yandex, Seznam,
// Naver) which pages are new or changed, so a new product doesn't wait for their next visit. Google
// doesn't take part: it finds new products through sitemap.xml and the product feed.
// See indexnow.org. The key is public by design: it is also a file on the website (public/<key>.txt).
import { createHash } from "node:crypto";
import { collection } from "./store/index.js";
import { listCategories, listProducts } from "./repositories/productRepo.js";

const KEY = "5d0f6c1be7a94b7f9c3e2a8d41f07b66";
const env = (k) => (process.env[k] ?? "").trim();
const site = () => (env("PUBLIC_SITE_URL") || "https://www.mirasha.in").replace(/\/+$/, "");
// only the real server announces, never a developer's computer
const on = () => Boolean(env("INDEXNOW_URL") || env("RENDER") || env("NODE_ENV") === "production") && site().startsWith("https://");
const hash = (...parts) => createHash("sha1").update(JSON.stringify(parts)).digest("hex");

/** Every page made from the shop's data, with a fingerprint of what visitors see there. */
async function pages() {
  const [products, categories, posts] = await Promise.all([listProducts(), listCategories(), collection("posts").find({ published: true })]);
  return new Map([
    ...products.map((p) => [`/products/${p.slug}`, hash(p.name, p.tagline, p.description, p.benefits, p.keyIngredients, p.howToUse, p.dosage, p.faq, p.images, p.seoTitle, p.seoDescription, (p.variants ?? []).map((v) => [v.label, v.price, v.mrp, v.stock > 0]))]),
    ...categories.map((c) => [`/shop/${c.slug}`, hash(c.name, c.description, c.count)]),
    ...posts.map((p) => [`/blog/${p.slug}`, hash(p.title, p.excerpt, p.cover, p.sections)]),
  ]);
}

async function announce() {
  const sent = collection("search_notices");
  const [now, before] = await Promise.all([pages(), sent.find({})]);
  const known = new Map(before.map((d) => [d.path, d]));
  const changed = [...now].filter(([path, mark]) => known.get(path)?.mark !== mark);
  const removed = before.filter((d) => !now.has(d.path));
  const urls = [...changed.map(([path]) => path), ...removed.map((d) => d.path)].slice(0, 5000).map((path) => site() + path);
  if (!urls.length) return;
  const res = await fetch(env("INDEXNOW_URL") || "https://api.indexnow.org/indexnow", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ host: new URL(site()).host, key: KEY, keyLocation: `${site()}/${KEY}.txt`, urlList: urls }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return console.error("[indexnow] answered", res.status); // tried again with the next change
  for (const [path, mark] of changed) await (known.has(path) ? sent.updateOne({ path }, { mark }) : sent.insertOne({ path, mark }));
  for (const d of removed) await sent.deleteOne({ _id: d._id });
  console.log(`[indexnow] told search engines about ${urls.length} page${urls.length === 1 ? "" : "s"}`);
}

let timer = null;
/** Called after every change to the shop. Several changes in a row become one notice. */
export function announceSoon() {
  if (!on()) return;
  clearTimeout(timer);
  timer = setTimeout(() => announce().catch((err) => console.error("[indexnow]", err.message)), Number(env("INDEXNOW_WAIT_MS") || 60_000));
  timer.unref();
}
