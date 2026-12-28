// Product reviews written by customers who bought the product. They show at once; an admin can
// hide one (it can be shown again, and the customer can't bring it back) or delete it for good.
import { collection } from "./store/index.js";
import { deleteUpload, findUpload, saveUpload, uploadId } from "./uploads.js";
import { refreshSite } from "./site-refresh.js";
import { text } from "./validate.js";
import { queue } from "./turn.js";

export const MAX_PHOTOS = 5;
const BOUGHT = new Set(["paid", "processing", "shipped", "delivered"]);
const fail = (status, message) => Object.assign(new Error(message), { status });

export const isPublic = (r) => r.status !== "hidden";
const photoOwner = (user) => `customer:${user._id}`;

/** Slugs of everything this customer has paid for (cash on delivery counts once it is sent). */
export async function boughtBy(userId) {
  const orders = await collection("orders").find({ userId });
  return new Set(orders.filter((o) => BOUGHT.has(o.status)).flatMap((o) => (o.items ?? []).map((i) => i.slug)).filter(Boolean));
}

/** The type from the file's own first bytes: what the browser says about it can't be trusted. */
export function photoType(b) {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** What visitors may see of a review. */
export const publicReview = ({ _id, name, rating, title, text, images, at }) => ({ _id, name, rating, title, text, images: images ?? [], at });

export async function publicReviews(slug) {
  return (await collection("reviews").find({ slug }, { sort: { at: -1 } })).filter(isPublic).map(publicReview);
}

/** A product's stars are the average of its public reviews. */
async function updateRating(slug) {
  const list = (await collection("reviews").find({ slug })).filter(isPublic);
  const rating = list.length ? Math.round((list.reduce((s, r) => s + r.rating, 0) / list.length) * 10) / 10 : 0;
  await collection("products").updateOne({ slug }, { rating, reviewCount: list.length });
}

const dropPhotos = (urls) => Promise.all(urls.map((u) => deleteUpload(uploadId(u)).catch(() => {})));

/** Keeps a photo until its review is saved; ones left over from an abandoned form are cleaned up. */
export async function savePhoto(user, buffer, contentType) {
  const pending = collection("review_photos");
  const waiting = await pending.find({ userId: user._id });
  const old = waiting.filter((p) => Date.now() - Date.parse(p.createdAt) > 60 * 60 * 1000);
  if (waiting.length - old.length >= 20) throw fail(429, "That's a lot of photos. Please save your review first, or try again in an hour.");
  const used = new Set((await collection("reviews").find({ userId: user._id })).flatMap((r) => r.images ?? []));
  await dropPhotos(old.map((p) => p.url).filter((u) => !used.has(u)));
  for (const p of old) await pending.deleteOne({ _id: p._id });
  const { url } = await saveUpload(buffer, { contentType, filename: "review", uploadedBy: photoOwner(user) });
  await pending.insertOne({ userId: user._id, url });
  return url;
}

/** Photos of a deleted account that never became part of a review. */
export async function dropPendingPhotos(userId) {
  const pending = collection("review_photos");
  const left = await pending.find({ userId });
  await dropPhotos(left.map((p) => p.url));
  for (const p of left) await pending.deleteOne({ _id: p._id });
}

async function checkedPhotos(list, user) {
  const urls = [...new Set((Array.isArray(list) ? list : []).map(String))];
  if (urls.length > MAX_PHOTOS) throw fail(400, `You can add up to ${MAX_PHOTOS} photos.`);
  for (const url of urls) {
    const file = await findUpload(uploadId(url));
    // only photos this customer uploaded for a review, never any other file or address
    if (!file || file.uploadedBy !== photoOwner(user) || url !== `/api/uploads/${uploadId(url)}`) throw fail(400, "One of the photos couldn't be used. Please add it again.");
  }
  return urls;
}

const oneByOne = queue(); // otherwise two at once become two reviews by the same person
export const saveReview = (user, body) => oneByOne(() => writeReview(user, body));

async function writeReview(user, body) {
  const slug = String(body?.slug ?? "");
  const rating = Number(body?.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw fail(400, "Please choose 1 to 5 stars.");
  if (!(await boughtBy(user._id)).has(slug)) throw fail(403, "Only customers who bought this product can review it.");
  const product = await collection("products").findOne({ slug });
  if (!product) throw fail(404, "Product not found");
  const images = await checkedPhotos(body?.images, user);
  const reviews = collection("reviews");
  const before = await reviews.findOne({ userId: user._id, slug });
  const doc = { slug, product: product.name, userId: user._id, name: user.name.split(" ")[0], rating, title: text(body?.title, 120), text: text(body?.text, 2000), images, status: before?.status === "hidden" ? "hidden" : "approved", at: new Date().toISOString() };
  const review = before ? await reviews.updateOne({ _id: before._id }, doc) : await reviews.insertOne(doc);
  await dropPhotos((before?.images ?? []).filter((u) => !images.includes(u)));
  for (const url of images) await collection("review_photos").deleteOne({ userId: user._id, url });
  await updateRating(slug);
  void refreshSite();
  return review;
}

export async function setReviewStatus(id, status) {
  const review = await collection("reviews").updateOne({ _id: id }, { status });
  if (!review) throw fail(404, "Not found");
  await updateRating(review.slug);
  return review;
}

export async function deleteReview(id) {
  const review = await collection("reviews").findOne({ _id: id });
  if (!review) throw fail(404, "Not found");
  await collection("reviews").deleteOne({ _id: id });
  await dropPhotos(review.images ?? []);
  await updateRating(review.slug);
  return review;
}
