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

const at = (b, from, text) => b.toString("latin1", from, from + text.length) === text;
/** Is this really such a file? Checked by its first bytes, because the type is only what the sender claims. */
export function looksLike(b, type) {
  if (b.length < 12) return false;
  switch (type) {
    case "image/jpeg": return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case "image/png": return at(b, 0, "\x89PNG\r\n\x1a\n");
    case "image/webp": return at(b, 0, "RIFF") && at(b, 8, "WEBP");
    case "image/gif": return at(b, 0, "GIF87a") || at(b, 0, "GIF89a");
    case "image/avif": return at(b, 4, "ftyp") && /avi[fs]|mif1|msf1/.test(b.toString("latin1", 8, 40));
    case "video/webm": return b.readUInt32BE(0) === 0x1a45dfa3;
    case "video/mp4":
    case "video/quicktime": return ["ftyp", "moov", "mdat", "free", "wide", "skip"].some((box) => at(b, 4, box)); // older .mov files start with other parts
    default: return false;
  }
}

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
