import { collection } from "./index.js";
import products from "../data/products.js";
import posts from "../data/posts.js";
import { coupons, knowledge, offers, settings, testimonials, videos } from "../data/content.js";

const DEFAULTS = {
  products,
  posts: posts.map((p) => ({ ...p, published: true })),
  offers,
  coupons,
  testimonials,
  videos,
  knowledge,
  settings: [settings],
};

/** Fills each empty collection with its defaults. Never touches collections that have data. */
export async function seedIfEmpty() {
  for (const [name, docs] of Object.entries(DEFAULTS)) {
    const col = collection(name);
    if ((await col.count({})) === 0) {
      await col.insertMany(docs);
      console.log(`[seed] ${name}: ${docs.length} documents`);
    }
  }
}

/** Upserts the catalogue by slug - used by `npm run seed` after editing products.js. */
export async function syncProducts() {
  const col = collection("products");
  let created = 0, updated = 0;
  for (const p of products) {
    if (await col.findOne({ slug: p.slug })) {
      await col.updateOne({ slug: p.slug }, p);
      updated++;
    } else {
      await col.insertOne(p);
      created++;
    }
  }
  return { created, updated };
}
