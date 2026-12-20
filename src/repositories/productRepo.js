import { collection } from "../store/index.js";
import { categories as categoryList } from "../data/products.js";

const SORTS = {
  featured: (a, b) => Number(b.isFeatured) - Number(a.isFeatured) || b.reviewCount - a.reviewCount,
  "price-asc": (a, b) => a.variants[0].price - b.variants[0].price,
  "price-desc": (a, b) => b.variants[0].price - a.variants[0].price,
  rating: (a, b) => b.rating - a.rating,
  popular: (a, b) => b.reviewCount - a.reviewCount,
};

const active = (p) => p.isActive !== false;

export async function listProducts({ category, q, featured, bestseller, combos, sort = "featured", limit } = {}) {
  const needle = q?.toLowerCase();
  let items = (await collection("products").find({})).filter(
    (p) =>
      active(p) &&
      (!category || p.category === category) &&
      (!featured || p.isFeatured) &&
      (!bestseller || p.isBestseller) &&
      (combos === undefined || Boolean(p.isCombo) === combos) &&
      (!needle || [p.name, p.tagline, p.sanskritName, ...(p.tags ?? [])].some((s) => s?.toLowerCase().includes(needle)))
  );
  items = items.sort(SORTS[sort] ?? SORTS.featured);
  return limit ? items.slice(0, limit) : items;
}

export async function getProduct(slug) {
  const p = await collection("products").findOne({ slug });
  return p && active(p) ? p : null;
}

export async function getProductsBySlugs(slugs) {
  const all = await collection("products").find({});
  return all.filter((p) => slugs.includes(p.slug) && active(p));
}

export async function listCategories() {
  const products = await listProducts();
  return categoryList.map((c) => ({ ...c, count: products.filter((p) => p.category === c.slug).length }));
}
