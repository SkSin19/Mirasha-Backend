import { collection } from "../store/index.js";

/*
 * Retrieval for the chat assistant (the "R" in RAG).
 *
 * Today: a BM25 keyword index over products, blog sections and admin-managed knowledge
 * documents, rebuilt from the store at most once a minute.
 *
 * Later (embeddings): keep `retrieve(query, k)` as the only entry point. Store a vector per
 * chunk when it is created/edited (chunk text below is already the unit to embed), embed the
 * query, rank by cosine similarity, and optionally blend with the BM25 score below
 * (hybrid search). Nothing outside this file needs to change.
 */

const STOP = new Set("a an and are as at be by can do does for from has have how i in is it its me my of on or our should the this to was what when which who why will with you your".split(" "));

const tokenize = (text) =>
  String(text)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP.has(t))
    // crude stemming so "gummies"/"gummy", "benefits"/"benefit" match
    .map((t) => t.replace(/(ies)$/, "y").replace(/(es|s)$/, ""));

async function buildChunks() {
  const [products, posts, knowledge] = await Promise.all([
    collection("products").find({}),
    collection("posts").find({ published: true }),
    collection("knowledge").find({}),
  ]);
  const chunks = [];
  for (const p of products.filter((x) => x.isActive !== false)) {
    const v = p.variants?.[0];
    chunks.push({
      id: `product:${p.slug}`,
      source: { type: "product", title: p.name, url: `/products/${p.slug}` },
      text: [
        `${p.name}${p.isCombo ? " (combo)" : ""} - ${p.tagline}.`,
        p.description,
        v ? `Price ₹${v.price} (MRP ₹${v.mrp}) for ${v.label}.${v.stock > 0 ? "" : " Currently out of stock."}` : "",
        p.benefits?.length ? `Benefits: ${p.benefits.join("; ")}.` : "",
        p.keyIngredients?.length ? `Ingredients: ${p.keyIngredients.map((i) => i.name).join(", ")}.` : "",
        p.dosage ? `How to use: ${p.dosage}. ${p.howToUse ?? ""}` : "",
        p.precautions?.length ? `Precautions: ${p.precautions.join(" ")}` : "",
      ]
        .filter(Boolean)
        .join(" "),
    });
  }
  for (const post of posts) {
    for (const [i, s] of (post.sections ?? []).entries()) {
      chunks.push({
        id: `post:${post.slug}:${i}`,
        source: { type: "article", title: post.title, url: `/blog/${post.slug}` },
        text: [`${post.title} - ${s.heading}.`, ...(s.body ?? []), ...(s.points ?? []).map((pt) => `• ${pt}`)].join(" "),
      });
    }
  }
  for (const k of knowledge) {
    chunks.push({ id: `kb:${k._id}`, source: { type: "info", title: k.title }, text: `${k.title}. ${k.body}` });
  }
  return chunks;
}

// BM25 over the chunks
function index(chunks) {
  const docs = chunks.map((c) => {
    const tokens = tokenize(`${c.source.title} ${c.text}`);
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { chunk: c, tf, len: tokens.length };
  });
  const df = new Map();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / Math.max(1, docs.length);
  return { docs, df, avgLen, n: docs.length };
}

let cache = { at: 0, idx: null };
const TTL_MS = 60_000;

async function getIndex() {
  if (!cache.idx || Date.now() - cache.at > TTL_MS) cache = { at: Date.now(), idx: index(await buildChunks()) };
  return cache.idx;
}

/** Returns the k most relevant chunks for a query: [{ text, source, score }]. */
export async function retrieve(query, k = 6) {
  const { docs, df, avgLen, n } = await getIndex();
  const q = [...new Set(tokenize(query))];
  const K1 = 1.4, B = 0.75;
  return docs
    .map((d) => {
      let score = 0;
      for (const t of q) {
        const f = d.tf.get(t);
        if (!f) continue;
        const idf = Math.log(1 + (n - df.get(t) + 0.5) / (df.get(t) + 0.5));
        score += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * d.len) / avgLen)));
      }
      return { text: d.chunk.text, source: d.chunk.source, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

export function invalidateIndex() {
  cache = { at: 0, idx: null };
}
