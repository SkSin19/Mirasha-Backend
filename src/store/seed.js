import { collection } from "./index.js";
import products, { categories } from "../data/products.js";
import posts from "../data/posts.js";
import { coupons, knowledge, offers, settings, testimonials, videos } from "../data/content.js";

const DEFAULTS = {
  products,
  categories: [
    ...categories.map((c, i) => ({ ...c, order: i + 1 })),
    { slug: "home-screen", name: "Home screen", description: "Products shown on the website's home page. Drag them into the order you want.", order: 0 },
  ],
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

/** Settings added after the site first went live get their default once. */
export async function addNewSettings() {
  const col = collection("settings");
  const saved = await col.findOne({ key: "site" });
  const missing = Object.fromEntries(Object.entries(settings).filter(([k]) => saved && saved[k] === undefined));
  // these two existed but were empty until the shop gave its times; only the first time, so an admin can empty them again
  if (missing.timesGiven) for (const k of ["deliveryNote", "damageWindow"]) if (!String(saved[k] ?? "").trim()) missing[k] = settings[k];
  if (Object.keys(missing).length) await col.updateOne({ key: "site" }, missing);
}

/** Category names typed on the page used to be stored apart; now they belong to the category itself. */
export async function adoptCategoryText() {
  const text = collection("page_content");
  for (const cat of await collection("categories").find({})) {
    for (const field of ["name", "description"]) {
      const typed = await text.findOne({ key: `category.${cat.slug}.${field}` });
      if (typeof typed?.value !== "string") continue;
      await collection("categories").updateOne({ _id: cat._id }, { [field]: typed.value });
      await text.deleteOne({ key: typed.key });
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
