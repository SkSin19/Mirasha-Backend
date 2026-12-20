import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { isDBConnected } from "../config/db.js";

/*
 * Minimal document store used by every route. Two drivers, same interface:
 *  - MongoDB (when MONGODB_URI is set and reachable) via the native driver
 *  - JSON files in backend/.data/ for local development without a database
 *
 * Documents always carry a string `_id`. Filters are plain equality objects
 * ({ slug: "x", status: "paid" }); anything fancier is done in JS by the caller.
 */

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../.data");

function matches(doc, filter = {}) {
  return Object.entries(filter).every(([k, v]) => doc[k] === v);
}

function sortDocs(docs, sort) {
  if (!sort) return docs;
  const [[field, dir]] = Object.entries(sort);
  return [...docs].sort((a, b) => (a[field] > b[field] ? dir : a[field] < b[field] ? -dir : 0));
}

// ---------- JSON file driver ----------

const fileCache = new Map();
const pendingWrites = new Map();

function fileCollection(name) {
  const file = join(DATA_DIR, `${name}.json`);
  const load = () => {
    if (!fileCache.has(name)) {
      fileCache.set(name, existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
    }
    return fileCache.get(name);
  };
  // Debounced, atomic write (temp file + rename) so a crash never leaves half a file.
  const persist = () => {
    clearTimeout(pendingWrites.get(name));
    pendingWrites.set(
      name,
      setTimeout(() => {
        mkdirSync(DATA_DIR, { recursive: true });
        writeFileSync(`${file}.tmp`, JSON.stringify(fileCache.get(name), null, 2));
        renameSync(`${file}.tmp`, file);
      }, 50)
    );
  };

  return {
    async find(filter, { sort, limit } = {}) {
      let docs = load().filter((d) => matches(d, filter));
      docs = sortDocs(docs, sort);
      return structuredClone(limit ? docs.slice(0, limit) : docs);
    },
    async findOne(filter) {
      const doc = load().find((d) => matches(d, filter));
      return doc ? structuredClone(doc) : null;
    },
    async count(filter) {
      return load().filter((d) => matches(d, filter)).length;
    },
    async insertOne(doc) {
      const now = new Date().toISOString();
      const full = { _id: randomUUID(), createdAt: now, updatedAt: now, ...doc };
      load().push(full);
      persist();
      return structuredClone(full);
    },
    async insertMany(docs) {
      const out = [];
      for (const d of docs) out.push(await this.insertOne(d));
      return out;
    },
    async updateOne(filter, set) {
      const doc = load().find((d) => matches(d, filter));
      if (!doc) return null;
      Object.assign(doc, set, { updatedAt: new Date().toISOString() });
      persist();
      return structuredClone(doc);
    },
    async deleteOne(filter) {
      const docs = load();
      const i = docs.findIndex((d) => matches(d, filter));
      if (i === -1) return false;
      docs.splice(i, 1);
      persist();
      return true;
    },
  };
}

// ---------- MongoDB driver ----------

function mongoCollection(name) {
  const col = () => mongoose.connection.db.collection(name);
  return {
    async find(filter = {}, { sort, limit } = {}) {
      let cursor = col().find(filter);
      if (sort) cursor = cursor.sort(sort);
      if (limit) cursor = cursor.limit(limit);
      return cursor.toArray();
    },
    async findOne(filter) {
      return col().findOne(filter);
    },
    async count(filter = {}) {
      return col().countDocuments(filter);
    },
    async insertOne(doc) {
      const now = new Date().toISOString();
      const full = { _id: randomUUID(), createdAt: now, updatedAt: now, ...doc };
      await col().insertOne(full);
      return full;
    },
    async insertMany(docs) {
      const now = new Date().toISOString();
      const full = docs.map((d) => ({ _id: randomUUID(), createdAt: now, updatedAt: now, ...d }));
      if (full.length) await col().insertMany(full);
      return full;
    },
    async updateOne(filter, set) {
      return col().findOneAndUpdate(filter, { $set: { ...set, updatedAt: new Date().toISOString() } }, { returnDocument: "after" });
    },
    async deleteOne(filter) {
      const res = await col().deleteOne(filter);
      return res.deletedCount > 0;
    },
  };
}

export function collection(name) {
  return isDBConnected() ? mongoCollection(name) : fileCollection(name);
}

export const storeKind = () => (isDBConnected() ? "mongodb" : "file");
