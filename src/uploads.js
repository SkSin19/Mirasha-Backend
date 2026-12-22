import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { isDBConnected } from "./config/db.js";

/*
 * Uploaded images and videos (product photos, posters, reels).
 *  - MongoDB connected: stored in GridFS (bucket "uploads"), so they survive redeploys.
 *  - File store: saved under backend/.data/uploads/.
 * Served at /api/uploads/:id with HTTP Range support (needed for video seeking).
 */

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../.data/uploads");
const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: "uploads" });

export const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif", "video/mp4", "video/webm", "video/quicktime"]);

export async function saveUpload(buffer, { contentType, filename, uploadedBy }) {
  const id = randomUUID();
  if (isDBConnected()) {
    await new Promise((resolve, reject) => {
      const stream = bucket().openUploadStreamWithId(id, filename || id, { metadata: { contentType, uploadedBy } });
      stream.on("finish", resolve).on("error", reject);
      stream.end(buffer);
    });
  } else {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(join(DIR, id), buffer);
    writeFileSync(join(DIR, `${id}.json`), JSON.stringify({ contentType, filename, uploadedBy }));
  }
  return { id, url: `/api/uploads/${id}` };
}

/** The id in /api/uploads/<id>. */
export const uploadId = (url) => String(url).split("/").pop();

export async function deleteUpload(id) {
  if (!(await findUpload(id))) return;
  if (isDBConnected()) return bucket().delete(id);
  for (const f of [id, `${id}.json`]) rmSync(join(DIR, f), { force: true });
}

/** { size, contentType, uploadedBy, open(start, end) => readable } or null */
export async function findUpload(id) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  if (isDBConnected()) {
    const [file] = await bucket().find({ _id: id }).toArray();
    if (!file) return null;
    return {
      size: file.length,
      contentType: file.metadata?.contentType ?? "application/octet-stream",
      uploadedBy: file.metadata?.uploadedBy,
      open: (start, end) => bucket().openDownloadStream(id, { start, end: end + 1 }),
    };
  }
  const path = join(DIR, id);
  if (!existsSync(path)) return null;
  const meta = JSON.parse(readFileSync(`${path}.json`, "utf8"));
  return { size: statSync(path).size, contentType: meta.contentType, uploadedBy: meta.uploadedBy, open: (start, end) => createReadStream(path, { start, end }) };
}
