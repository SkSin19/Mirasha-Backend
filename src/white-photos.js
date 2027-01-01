// The product photos on a plain white background are at /products/white/ on the website. This moves
// products and articles from the old photo to the white one of the same name, once that one is really
// online: Shopify downloads the photos itself, so they must be there first. Products without a white
// photo yet keep what they have. Safe to repeat; photos chosen by an admin are never touched.
import { audit, labelOf } from "./audit.js";
import { noteEdit, pushEdit } from "./shopify-sync.js";
import { refreshSite } from "./site-refresh.js";
import { collection } from "./store/index.js";

const OLD = /^\/products\/([a-z0-9-]+\.jpg)$/;
const ACTOR = { user: { _id: "system", email: "system", name: "Website" }, ip: null };
const site = () => (process.env.PUBLIC_SITE_URL || "https://www.mirasha.in").trim().replace(/\/+$/, "");

async function online(path) {
  try {
    const res = await fetch(site() + path, { method: "HEAD", signal: AbortSignal.timeout(10000) });
    return res.ok && (res.headers.get("content-type") ?? "").startsWith("image/");
  } catch {
    return false;
  }
}

/** Returns how many still have an old photo. */
export async function useWhitePhotos() {
  const known = new Map();
  const white = async (src) => {
    const name = OLD.exec(src ?? "")?.[1];
    if (!name) return src;
    const path = `/products/white/${name}`;
    if (!known.has(path)) known.set(path, await online(path));
    return known.get(path) ? path : src;
  };
  const save = async (name, doc, field, value) => {
    await collection(name).updateOne({ _id: doc._id }, { [field]: value });
    await audit(ACTOR, { action: "update", resource: name, target: { id: doc._id, label: labelOf(doc) }, changes: [{ field, from: doc[field], to: value }] });
  };
  let changed = 0;
  let left = 0;

  for (const { _id } of await collection("products").find({})) {
    const p = await collection("products").findOne({ _id }); // as it is now, not as it was before the photos above it were checked
    if (!p?.images?.some((src) => OLD.test(src))) continue;
    const images = [];
    for (const src of p.images) images.push(await white(src));
    if (images.some((src) => OLD.test(src))) left++;
    if (images.every((src, i) => src === p.images[i])) continue;
    const edited = await noteEdit(p, { ...p, images });
    await save("products", p, "images", images);
    if (edited) await pushEdit(_id);
    changed++;
  }
  for (const post of await collection("posts").find({})) {
    const cover = await white(post.cover);
    if (OLD.test(cover ?? "")) left++;
    if (cover === post.cover) continue;
    await save("posts", post, "cover", cover);
    changed++;
  }
  if (changed) {
    console.log(`[photos] ${changed} moved to the white background photos, ${left} left`);
    await refreshSite();
  }
  return left;
}

/** At the start and, as the website may be updated a little later than this server, for an hour after it. */
export function startWhitePhotos() {
  const every = Number(process.env.WHITE_PHOTOS_CHECK_MS) || 5 * 60 * 1000;
  const end = Date.now() + 60 * 60 * 1000;
  const again = async () => {
    const left = await useWhitePhotos().catch((err) => (console.error("[photos]", err.message), 1));
    if (left && Date.now() < end) setTimeout(again, every).unref();
  };
  setTimeout(again, Math.min(every, 20_000)).unref();
}
