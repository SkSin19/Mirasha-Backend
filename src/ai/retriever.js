import { collection } from "../store/index.js";
import { forgetPolicies, siteGuide } from "./site-guide.js";
import { expand, tokenize } from "./semantic.js";

/*
 * Retrieval for the chat assistant (the "R" in RAG).
 *
 * Today: a BM25 index, searched by meaning (./semantic.js: synonyms, Hindi words, typos), over products, blog sections, how the website works (./site-guide.js) and admin-managed knowledge
 * documents, rebuilt from the store at most once a minute.
 *
 * Later (embeddings): keep `retrieve(query, k)` as the only entry point. Store a vector per
 * chunk when it is created/edited (chunk text below is already the unit to embed), embed the
 * query, rank by cosine similarity, and optionally blend with the BM25 score below
 * (hybrid search). Nothing outside this file needs to change.
 */

async function buildChunks() {
  const [products, posts, knowledge, guide] = await Promise.all([
    collection("products").find({}),
    collection("posts").find({ published: true }),
    collection("knowledge").find({}),
    siteGuide(),
  ]);
  const chunks = [];
  for (const p of products.filter((x) => x.isActive !== false)) {
    const v = p.variants?.[0];
    chunks.push({
      id: `product:${p.slug}`,
      source: { type: "product", title: p.name, slug: p.slug },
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
        source: { type: "article", title: post.title, slug: post.slug },
        text: [`${post.title} - ${s.heading}.`, ...(s.body ?? []), ...(s.points ?? []).map((pt) => `• ${pt}`)].join(" "),
      });
    }
  }
  for (const k of knowledge) {
    chunks.push({ id: `kb:${k._id}`, source: { type: "info", title: k.title }, text: `${k.title}. ${String(k.body).replace(/\s*\(Placeholder[^)]*\)/i, "")}` });
  }
  for (const g of guide) chunks.push({ id: `guide:${g.title}`, source: { type: "guide", title: g.title, pages: g.pages }, text: `${g.title}. ${g.text}` });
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
  return { docs, df, avgLen, n: docs.length, vocab: new Set(df.keys()) };
}

let cache = { at: 0, idx: null };
const TTL_MS = 60_000;

async function getIndex() {
  if (!cache.idx || Date.now() - cache.at > TTL_MS) cache = { at: Date.now(), idx: index(await buildChunks()) };
  return cache.idx;
}

/** Returns the k most relevant chunks for a query: [{ text, source, score }]. `types` keeps only those kinds. */
export async function retrieve(query, k = 6, types) {
  const { docs, df, avgLen, n, vocab } = await getIndex();
  const q = expand(query, vocab);
  const K1 = 1.4, B = 0.75;
  return docs
    .filter((d) => !types || types.includes(d.chunk.source.type))
    .map((d) => {
      let score = 0;
      for (const [t, much] of q) {
        const f = d.tf.get(t);
        if (!f) continue;
        const idf = Math.log(1 + (n - df.get(t) + 0.5) / (df.get(t) + 0.5));
        score += much * idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * d.len) / avgLen)));
      }
      return { text: d.chunk.text, source: d.chunk.source, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

export function invalidateIndex() {
  cache = { at: 0, idx: null };
  forgetPolicies();
}
