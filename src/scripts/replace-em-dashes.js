// Replaces every em dash (—) with a normal hyphen (-) in the stored site content: products,
// blog posts, site text, settings, offers, reviews, the assistant's knowledge, orders, and so on.
// Works on MongoDB when MONGODB_URI connects, otherwise on the local file store (backend/.data).
// Safe to run more than once. The admin activity log is left untouched, so past entries stay as recorded.
//
//   npm run replace-em-dashes
import { readdirSync } from "node:fs";
import mongoose from "mongoose";
import { connectDB } from "../config/db.js";
import { collection, storeKind } from "../store/index.js";

const SKIP_COLLECTIONS = new Set(["audit_logs"]);
const SKIP_FIELDS = new Set(["_id", "passwordHash", "createdAt", "updatedAt"]);
const EM_DASH = "\u2014";

let replaced = 0;
function clean(value) {
  if (typeof value === "string") {
    if (!value.includes(EM_DASH)) return value;
    replaced += value.split(EM_DASH).length - 1;
    return value.replaceAll(EM_DASH, "-");
  }
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object" && value.constructor === Object) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SKIP_FIELDS.has(k) ? v : clean(v)]));
  }
  return value;
}

await connectDB();
const names =
  storeKind() === "mongodb"
    ? (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name)
    : readdirSync(new URL("../../.data/", import.meta.url)).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));

for (const name of names.filter((n) => !SKIP_COLLECTIONS.has(n) && !n.startsWith("uploads") && !n.startsWith("system."))) {
  const before = replaced;
  let docs = 0;
  for (const doc of await collection(name).find({})) {
    const { _id, ...rest } = doc;
    const next = clean(rest);
    if (JSON.stringify(next) !== JSON.stringify(rest)) {
      // only the fields that changed
      const changed = Object.fromEntries(Object.entries(next).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(rest[k])));
      await collection(name).updateOne({ _id }, changed);
      docs++;
    }
  }
  if (docs) console.log(`${name}: ${replaced - before} em dashes in ${docs} document(s)`);
}
console.log(`Done (${storeKind()}): ${replaced} em dashes replaced.`);
await new Promise((r) => setTimeout(r, 200)); // let the file store flush
if (mongoose.connection.readyState === 1) await mongoose.disconnect();
