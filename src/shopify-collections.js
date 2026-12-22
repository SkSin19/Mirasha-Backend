// Categories on the website = collections in Shopify, plus one extra collection, "Home screen",
// that decides which products are on the home page and in which order.
//
// Both sides can change who is in a collection. `seen` is the list as both sides last agreed on:
// whatever differs from it on one side was changed there and is copied to the other.
import { collection } from "./store/index.js";

export const HOME = "home-screen";
const PAGE = 100;
const SETTLE_MS = 2 * 60 * 1000; // Shopify may take a moment to list a change we just made

export const onHome = (p) => p.onHome ?? Boolean(p.isBestseller);
export const isIn = (p, slug) => (slug === HOME ? onHome(p) : p.category === slug || (p.collections ?? []).includes(slug));

/** The product's fields after joining or leaving a category. */
function withMembership(p, slug, member) {
  if (isIn(p, slug) === member) return {};
  if (slug === HOME) return { onHome: member };
  const others = (p.collections ?? []).filter((s) => s !== slug);
  if (member) return p.category ? { collections: [...others, slug] } : { category: slug };
  if (p.category !== slug) return { collections: others };
  return { category: others[0] ?? "", collections: others.slice(1) };
}

const LIST = `query syncCollections($after: String) { collections(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { id handle title description } } }`;
const MEMBERS = `query syncMembers($id: ID!, $after: String) { collection(id: $id) { products(first: ${PAGE}, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } } } }`;

async function pages(read) {
  const nodes = [];
  let after = null;
  do {
    const page = await read(after);
    nodes.push(...page.nodes);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return nodes;
}

const html = (s) => (s ? `<p>${String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>` : "");

/** @param links Map of our product _id -> Shopify product id */
export async function syncCollections({ admin, check, links, log }) {
  const col = collection("categories");
  const products = collection("products");
  const remote = await pages(async (after) => (await admin(LIST, { after })).collections);
  const all = (await products.find({})).filter((p) => links.has(p._id));
  const byShopifyId = new Map(all.map((p) => [links.get(p._id), p]));
  const taken = new Set();

  for (const cat of await col.find({})) {
    if (cat.removed) continue; // deleted in Shopify: don't make it again
    const local = () => all.filter((p) => isIn(p, cat.slug)).map((p) => links.get(p._id));
    const theirs = remote.find((c) => c.id === cat.shopifyId) ?? remote.find((c) => c.handle === cat.slug);

    if (!theirs) {
      if (cat.shopifyId) {
        await col.updateOne({ _id: cat._id }, { removed: true, seen: null });
        log.push({ field: `Category ${cat.name}`, from: "shown", to: "hidden (collection deleted in Shopify)" });
        continue;
      }
      const ids = local();
      const source = (part) => ({ source: { title: "Products", inclusion: { selections: part.map((productId) => ({ productId })) } } });
      const r = await admin(`mutation syncCollectionNew($collection: CollectionCreateInput!) { collectionCreate(collection: $collection) { collection { id } userErrors { field message } } }`, {
        collection: { title: cat.name, handle: cat.slug, descriptionHtml: html(cat.description), sortOrder: "MANUAL", sources: [source(ids)] },
      });
      const { id } = check(r.collectionCreate).collection;
      taken.add(id);
      await col.updateOne({ _id: cat._id }, { shopifyId: id, seen: { title: cat.name, description: cat.description ?? "", ids }, recent: recently(ids, true) });
      continue;
    }

    taken.add(theirs.id);
    const now = (await pages(async (after) => (await admin(MEMBERS, { id: theirs.id, after })).collection?.products ?? { nodes: [], pageInfo: {} })).map((p) => p.id);
    // what we changed a moment ago counts, even if Shopify doesn't list it yet
    const recent = Object.fromEntries(Object.entries(cat.recent ?? {}).filter(([, r]) => r.until > Date.now() && now.includes(r.id) !== r.in)); // once Shopify lists it, later changes there count
    const listed = now.filter((id) => recent[key(id)]?.in !== false);
    for (const r of Object.values(recent)) if (r.in && !listed.includes(r.id)) listed.push(r.id);

    const seen = cat.seen ? new Set(cat.seen.ids) : null;
    const here = new Set(listed);
    for (const [id, p] of byShopifyId) {
      const added = here.has(id) && !(seen?.has(id) ?? false);
      const left = seen?.has(id) && !here.has(id);
      if (!added && !left) continue;
      const set = withMembership(p, cat.slug, added);
      if (!Object.keys(set).length) continue;
      await products.updateOne({ _id: p._id }, set);
      Object.assign(p, set);
      log.push({ field: `${p.name}: ${cat.name}`, from: added ? "not in it" : "in it", to: added ? "added" : "removed" });
    }

    // then the other way: what was changed on the website
    const ours = new Set(local());
    const join = [...ours].filter((id) => !here.has(id));
    const leave = [...here].filter((id) => byShopifyId.has(id) && !ours.has(id));
    for (const [ids, field] of [[join, "collectionsToJoin"], [leave, "collectionsToLeave"]]) {
      for (const id of ids) {
        const r = await admin(`mutation syncMembership($product: ProductUpdateInput!) { productUpdate(product: $product) { userErrors { field message } } }`, { product: { id, [field]: [theirs.id] } });
        // automatic collections choose their own products; accept what Shopify says
        if (r.productUpdate.userErrors.length) console.error(`[shopify-collections] ${cat.name}:`, r.productUpdate.userErrors[0].message);
      }
    }

    if (cat.slug === HOME) {
      for (const [i, id] of listed.entries()) {
        const p = byShopifyId.get(id);
        if (!p || p.homeOrder === i || !onHome(p)) continue;
        if (p.homeOrder !== undefined) log.push({ field: `${p.name}: place on the home screen`, from: p.homeOrder + 1, to: i + 1 });
        await products.updateOne({ _id: p._id }, { homeOrder: i });
      }
    }

    // name and description
    const set = {};
    const text = { title: theirs.title, description: theirs.description ?? "" };
    const send = {};
    for (const [their, our] of [["title", "name"], ["description", "description"]]) {
      if (text[their] === (cat[our] ?? "")) continue;
      if (cat.seen && cat.seen[their] === text[their]) send[their] = cat[our] ?? "";
      else if (cat.seen || text[their]) {
        set[our] = text[their];
        log.push({ field: `Category ${cat.name}: ${our}`, from: cat[our], to: text[their] });
        await collection("page_content").deleteOne({ key: `category.${cat.slug}.${our}` }); // older wording typed on the page
      }
    }
    if (Object.keys(send).length) {
      const r = await admin(`mutation syncCollectionText($collection: CollectionUpdateInput!) { collectionUpdate(collection: $collection) { userErrors { field message } } }`, {
        collection: { id: theirs.id, ...(send.title && { title: send.title }), ...("description" in send && { descriptionHtml: html(send.description) }) },
      });
      check(r.collectionUpdate);
      Object.assign(text, send);
    }
    // from here on the choice is explicit, no longer tied to the bestseller badge
    if (cat.slug === HOME) for (const p of all) if (p.onHome === undefined) await products.updateOne({ _id: p._id }, { onHome: onHome(p) });
    // only products we know: one that is linked later must count as new then
    const final = [...listed.filter((id) => byShopifyId.has(id) && !leave.includes(id)), ...join];
    await col.updateOne({ _id: cat._id }, { ...set, shopifyId: theirs.id, seen: { ...text, ids: final }, recent: { ...recent, ...recently(join, true), ...recently(leave, false) } });
  }

  // Collections made in Shopify become categories on the website.
  for (const c of remote) {
    if (taken.has(c.id) || c.handle === "frontpage") continue;
    const old = await col.findOne({ slug: c.handle });
    if (old) {
      // made again after it was deleted: show it again, membership follows with the next look
      if (old.removed) await col.updateOne({ _id: old._id }, { removed: false, shopifyId: c.id, seen: null });
      continue;
    }
    const ids = (await pages(async (after) => (await admin(MEMBERS, { id: c.id, after })).collection?.products ?? { nodes: [], pageInfo: {} })).map((p) => p.id);
    const cat = await col.insertOne({ slug: c.handle, name: c.title, description: c.description ?? "", order: 100, shopifyId: c.id, seen: { title: c.title, description: c.description ?? "", ids: ids.filter((id) => byShopifyId.has(id)) } });
    log.push({ field: `Category ${cat.name}`, from: undefined, to: "added from Shopify" });
    for (const id of ids) {
      const p = byShopifyId.get(id);
      const set = p ? withMembership(p, cat.slug, true) : {};
      if (!Object.keys(set).length) continue;
      await products.updateOne({ _id: p._id }, set);
      Object.assign(p, set);
    }
  }
}

// database keys can't contain dots or slashes safely, so use the number at the end of the id
const key = (id) => String(id).split("/").pop();
const recently = (ids, member) => Object.fromEntries(ids.map((id) => [key(id), { id, in: member, until: Date.now() + SETTLE_MS }]));
