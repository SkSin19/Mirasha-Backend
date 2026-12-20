import { collection } from "./store/index.js";

/*
 * Admin activity log. Every change an admin makes (site text, products, images, orders,
 * settings, users…) is recorded in the `audit_logs` collection with who, when and exactly
 * which fields changed from what to what. Read it at GET /api/admin/audit-logs.
 */

const IGNORED = new Set(["_id", "createdAt", "updatedAt", "passwordHash"]);
const MAX_VALUE = 600; // characters kept per before/after value

function clip(value) {
  if (value === undefined) return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}…` : value;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Field-level differences between two documents: [{ field, from, to }]. */
export function diff(before = {}, after = {}) {
  const fields = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const changes = [];
  for (const field of fields) {
    if (IGNORED.has(field)) continue;
    const from = before?.[field];
    const to = after?.[field];
    if (!same(from, to)) changes.push({ field, from: clip(from), to: clip(to) });
  }
  return changes;
}

/**
 * Records one admin action.
 * @param req      the request (for the admin's identity and IP)
 * @param action   "create" | "update" | "delete" | "upload" | "sync" | …
 * @param resource collection / area, e.g. "products", "page-content"
 * @param target   { id, label } of the thing changed
 * @param changes  [{ field, from, to }]
 * @param summary  one human-readable line
 */
export async function audit(req, { action, resource, target = {}, changes = [], summary }) {
  try {
    await collection("audit_logs").insertOne({
      at: new Date().toISOString(),
      admin: { id: req.user?._id, email: req.user?.email, name: req.user?.name },
      action,
      resource,
      targetId: target.id ?? null,
      targetLabel: target.label ?? null,
      changes,
      summary: summary ?? `${action} ${resource}${target.label ? ` "${target.label}"` : ""}`,
      ip: req.ip,
    });
  } catch (err) {
    // never fail the admin's change because the log write failed
    console.error("[audit] could not record entry:", err.message);
  }
}

/** A readable label for a document in the log. */
export const labelOf = (doc) => doc?.name ?? doc?.title ?? doc?.code ?? doc?.slug ?? doc?.orderNumber ?? doc?.email ?? doc?.url ?? doc?._id ?? null;
