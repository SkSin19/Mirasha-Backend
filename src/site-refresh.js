// The storefront keeps pages cached for a few minutes. After a change that didn't come from the
// admin panel (Shopify), tell it to drop that cache so visitors see the change right away.
// Signed with ADMIN_PATH, a secret both sides already share.
import { createHmac } from "node:crypto";
import { invalidateIndex } from "./ai/retriever.js";
import { announceSoon } from "./indexnow.js";

export async function refreshSite() {
  invalidateIndex(); // the assistant's search index
  announceSoon(); // search engines
  const secret = (process.env.ADMIN_PATH ?? "").trim();
  if (!secret) return;
  const site = (process.env.PUBLIC_SITE_URL || "https://www.mirasha.in").trim().replace(/\/+$/, "");
  const at = String(Date.now());
  try {
    const res = await fetch(`${site}/revalidate`, {
      method: "POST",
      headers: { "X-Mirasha-Time": at, "X-Mirasha-Signature": createHmac("sha256", secret).update(`revalidate:${at}`).digest("hex") },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) console.error("[refresh] the site answered", res.status);
  } catch (err) {
    console.error("[refresh] couldn't reach the site:", err.message);
  }
}
