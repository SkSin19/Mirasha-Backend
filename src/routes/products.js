import { Router } from "express";
import { listProducts, getProduct, listCategories } from "../repositories/productRepo.js";

const router = Router();

router.get("/products", async (req, res) => {
  // ?q=a&q=b arrives as a list: only the plain form counts
  const { category, q, sort, featured, bestseller, combos, home, limit } = Object.fromEntries(Object.entries(req.query).filter(([, v]) => typeof v === "string"));
  const products = await listProducts({
    category,
    q: q?.slice(0, 200),
    sort,
    featured: featured === "true",
    home: home === "true",
    bestseller: bestseller === "true",
    combos: combos === undefined ? undefined : combos === "true",
    limit: Number(limit) > 0 ? Math.min(Number(limit), 100) : undefined,
  });
  res.json({ count: products.length, products });
});

router.get("/products/:slug", async (req, res) => {
  const product = await getProduct(req.params.slug);
  if (!product) return res.status(404).json({ error: "Product not found" });
  const related = (await listProducts({ category: product.category }))
    .filter((p) => p.slug !== product.slug)
    .slice(0, 4);
  res.json({ product, related });
});

router.get("/categories", async (_req, res) => {
  res.json({ categories: await listCategories() });
});

export default router;
