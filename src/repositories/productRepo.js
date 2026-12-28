import { collection } from "../store/index.js";
import { buildIndex, search } from "../ai/semantic.js";
import { HOME, isIn, onHome } from "../shopify-collections.js";

const SORTS = {
  featured: (a, b) => Number(b.isFeatured) - Number(a.isFeatured) || b.reviewCount - a.reviewCount,
  "price-asc": (a, b) => a.variants[0].price - b.variants[0].price,
  "price-desc": (a, b) => b.variants[0].price - a.variants[0].price,
  rating: (a, b) => b.rating - a.rating,
  popular: (a, b) => b.reviewCount - a.reviewCount,
};

const active = (p) => p.isActive !== false;
const isCombo = (p) => Boolean(p.isCombo) || isIn(p, "combos");

export async function listProducts({ category, q, featured, bestseller, combos, home, sort = "featured", limit } = {}) {
  const all = await collection("products").find({});
  const found = q?.trim() ? new Set(search(buildIndex(all.map((p) => ({ key: p.slug, fields: [[`${p.name} ${p.sanskritName ?? ""}`, 5], [[p.tagline, p.form, p.category, ...(p.tags ?? [])].join(" "), 3.5], [(p.keyIngredients ?? []).map((i) => i.name).join(" "), 3], [(p.benefits ?? []).join(" "), 2], [p.description, 1]] }))), q).map((r) => r.key)) : null;
  let items = all.filter(
    (p) =>
      active(p) &&
      (!category || isIn(p, category)) &&
      (!home || onHome(p)) &&
      (!featured || p.isFeatured) &&
      (!bestseller || p.isBestseller) &&
      (combos === undefined || isCombo(p) === combos) &&
      (!found || found.has(p.slug))
  );
  items = items.sort(Object.hasOwn(SORTS, sort) ? SORTS[sort] : SORTS.featured);
  // the home screen follows the order of its collection in Shopify
  if (home) items = items.sort((a, b) => (a.homeOrder ?? 999) - (b.homeOrder ?? 999));
  items = items.map((p) => ({ ...p, isCombo: isCombo(p) }));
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
  const list = (await collection("categories").find({})).filter((c) => c.slug !== HOME && !c.removed).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return list.map(({ slug, name, description }) => ({ slug, name, description: description ?? "", count: products.filter((p) => isIn(p, slug)).length })).filter((c) => c.count > 0);
}
