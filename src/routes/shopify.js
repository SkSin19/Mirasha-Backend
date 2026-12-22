import { Router } from "express";
import { collection } from "../store/index.js";
import { requireUser } from "../auth.js";
import { audit, diff } from "../audit.js";
import { getProductsBySlugs } from "../repositories/productRepo.js";
import { priceCart } from "./orders.js";
import { schedulePull } from "../shopify-sync.js";
import { createShopifyCheckout, matchVariants, shopifyEnabled, toOrder, verifyWebhook } from "../shopify.js";

const router = Router();

/** Tells the storefront which checkout to show. */
router.get("/checkout/config", (_req, res) => {
  res.json({ provider: shopifyEnabled() ? "shopify" : "internal" });
});

/**
 * Builds a Shopify cart from the shopper's cart and returns Shopify's checkout URL.
 * Payment, address, shipping and the order itself are all handled by Shopify.
 */
router.post("/checkout/shopify", requireUser, async (req, res) => {
  if (!shopifyEnabled()) return res.status(503).json({ error: "Online payment isn't switched on yet." });
  // Validates the items against our catalogue (slugs, sizes, quantities) and, for our own
  // coupons, their rules: "first order only" can only be checked here. Codes that exist only in
  // Shopify are checked by Shopify.
  const code = String(req.body?.couponCode ?? "").trim().toUpperCase();
  const ours = code ? await collection("coupons").findOne({ code }) : null;
  const quote = await priceCart(req.body?.items, { user: req.user, couponCode: ours ? code : undefined });
  const products = await getProductsBySlugs([...new Set(quote.items.map((l) => l.slug))]);
  const lines = await matchVariants(quote.items, products);
  const checkout = await createShopifyCheckout({ lines, user: req.user, couponCode: req.body?.couponCode });
  res.json({ checkoutUrl: checkout.checkoutUrl });
});

// ---------- webhook ----------
// Registered in Shopify admin → Settings → Notifications → Webhooks (JSON format) for
// "Order creation", "Order update", "Order payment", "Order cancellation" and "Order fulfillment".
// Must be mounted with a raw body parser, because the signature is over the exact bytes.

const ORDER_TOPICS = new Set(["orders/create", "orders/updated", "orders/paid", "orders/cancelled", "orders/fulfilled", "orders/partially_fulfilled"]);
const SHOPIFY_ACTOR = { user: { _id: "shopify", email: "shopify", name: "Shopify" }, ip: null };
const TRACKED = ["status", "total", "financialStatus", "fulfillmentStatus", "paymentGateway"];

export async function shopifyWebhook(req, res) {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  if (!verifyWebhook(raw, req.get("X-Shopify-Hmac-Sha256"))) return res.status(401).json({ error: "Invalid signature" });
  const topic = req.get("X-Shopify-Topic") ?? "";
  // An order or a stock edit changes Shopify's counts: copy them to the website shortly after.
  if (ORDER_TOPICS.has(topic) || ["inventory_levels/update", "products/update"].includes(topic)) schedulePull();
  // Acknowledge anything we don't use, so Shopify doesn't keep retrying it.
  if (!ORDER_TOPICS.has(topic)) return res.json({ ok: true, ignored: topic });

  let payload;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    return res.status(400).json({ error: "Bad JSON" });
  }

  const products = await collection("products").find({});
  const bySku = new Map(products.flatMap((p) => p.variants.map((v) => [String(v.sku).toLowerCase(), p.slug])));
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p.slug]));
  const next = toOrder(payload, { slugFor: (l) => bySku.get(String(l.sku ?? "").toLowerCase()) ?? byName.get(String(l.title ?? "").toLowerCase()) ?? null });

  // Link it to the shopper's account: the id we put on the cart, else the same email.
  let userId = null;
  if (next.linkedUserId) userId = (await collection("users").findOne({ _id: next.linkedUserId }))?._id ?? null;
  if (!userId && next.customer.email) userId = (await collection("users").findOne({ email: next.customer.email.toLowerCase() }))?._id ?? null;
  delete next.linkedUserId;
  next.userId = userId;

  const orders = collection("orders");
  const existing = await orders.findOne({ shopifyOrderId: next.shopifyOrderId });
  const at = new Date().toISOString();
  if (!existing) {
    const order = await orders.insertOne({ ...next, timeline: [{ status: next.status, at: next.createdAt }] });
    await audit(SHOPIFY_ACTOR, {
      action: "create",
      resource: "orders",
      target: { id: order._id, label: order.orderNumber },
      summary: `Shopify order ${order.orderNumber} - ₹${order.total} (${order.financialStatus ?? "pending"})`,
    });
  } else {
    const { createdAt: _c, ...update } = next;
    const timeline = existing.status === next.status ? existing.timeline : [...(existing.timeline ?? []), { status: next.status, at }];
    const changes = diff(Object.fromEntries(TRACKED.map((k) => [k, existing[k]])), Object.fromEntries(TRACKED.map((k) => [k, next[k]])));
    await orders.updateOne({ _id: existing._id }, { ...update, timeline });
    if (changes.length) {
      await audit(SHOPIFY_ACTOR, {
        action: "update",
        resource: "orders",
        target: { id: existing._id, label: next.orderNumber },
        changes,
        summary: `Shopify order ${next.orderNumber} updated (${topic})`,
      });
    }
  }
  res.json({ ok: true });
}

export default router;
