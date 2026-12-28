import { Router } from "express";
import { collection } from "../store/index.js";
import { requireUser } from "../auth.js";
import { audit, diff } from "../audit.js";
import { getProductsBySlugs } from "../repositories/productRepo.js";
import { priceCart } from "./orders.js";
import { schedulePull } from "../shopify-sync.js";
import { cleanPhone } from "../otp.js";
import { createShopifyCheckout, matchVariants, shopifyEnabled, toOrder, toShipment, verifyWebhook } from "../shopify.js";
import { saveAddress } from "../addresses.js";
import { perVisitor } from "../limits.js";
import { text } from "../validate.js";

const router = Router();

/** Tells the storefront which checkout to show. */
router.get("/checkout/config", (_req, res) => {
  res.json({ provider: shopifyEnabled() ? "shopify" : "internal" });
});

/**
 * Builds a Shopify cart from the shopper's cart and returns Shopify's checkout URL.
 * Payment, address, shipping and the order itself are all handled by Shopify.
 */
router.post("/checkout/shopify", requireUser, perVisitor(30, 15), async (req, res) => {
  if (!shopifyEnabled()) return res.status(503).json({ error: "Online payment isn't switched on yet." });
  // Validates the items against our catalogue (slugs, sizes, quantities) and, for our own
  // coupons, their rules: "first order only" can only be checked here. Codes that exist only in
  // Shopify are checked by Shopify.
  const code = text(req.body?.couponCode, 60).toUpperCase();
  const ours = code ? await collection("coupons").findOne({ code }) : null;
  const quote = await priceCart(req.body?.items, { user: req.user, couponCode: ours ? code : undefined });
  const products = await getProductsBySlugs([...new Set(quote.items.map((l) => l.slug))]);
  const lines = await matchVariants(quote.items, products);
  const checkout = await createShopifyCheckout({ lines, user: req.user, couponCode: code, address: (req.user.addresses ?? []).find((a) => a.id && a.id === req.body?.addressId) });
  res.json({ checkoutUrl: checkout.checkoutUrl });
});

// ---------- webhook ----------
// Registered in Shopify admin → Settings → Notifications → Webhooks (JSON format) for
// "Order creation", "Order update", "Order payment", "Order cancellation" and "Order fulfillment".
// (With the app's read_orders permission they are registered automatically, see ensureWebhooks.)
// Must be mounted with a raw body parser, because the signature is over the exact bytes.

const ORDER_TOPICS = new Set(["orders/create", "orders/updated", "orders/paid", "orders/cancelled", "orders/fulfilled", "orders/partially_fulfilled"]);
const SHIPMENT_TOPICS = new Set(["fulfillments/create", "fulfillments/update"]);
const SHOPIFY_ACTOR = { user: { _id: "shopify", email: "shopify", name: "Shopify" }, ip: null };
const TRACKED = ["status", "total", "financialStatus", "fulfillmentStatus", "paymentGateway"];

// One order message at a time: Shopify sends "created" and "paid" together, and handling both at
// once would save the order twice.
let line = Promise.resolve();
function inTurn(job) {
  const run = line.then(job, job);
  line = run.catch(() => {});
  return run;
}

export async function shopifyWebhook(req, res) {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  if (!verifyWebhook(raw, req.get("X-Shopify-Hmac-Sha256"))) return res.status(401).json({ error: "Invalid signature" });
  const topic = req.get("X-Shopify-Topic") ?? "";
  // Something changed in Shopify (an order also changes stock): bring it to the website now.
  if (ORDER_TOPICS.has(topic) || topic === "orders/delete" || /^(products|collections|inventory_levels|discounts)\//.test(topic)) schedulePull();
  // Acknowledge anything we don't use, so Shopify doesn't keep retrying it.
  if (!ORDER_TOPICS.has(topic) && !SHIPMENT_TOPICS.has(topic) && topic !== "orders/delete") return res.json({ ok: true, ignored: topic });

  let payload;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    return res.status(400).json({ error: "Bad JSON" });
  }

  await inTurn(() => (topic === "orders/delete" ? removeOrder(payload) : SHIPMENT_TOPICS.has(topic) ? saveShipment(payload) : saveOrder(payload, topic)));
  res.json({ ok: true });
}

/**
 * An order deleted in Shopify (only possible for test orders and cancelled ones) goes here too. Its id is
 * remembered, because a late message about it would otherwise bring it back.
 */
async function removeOrder({ id }) {
  if (!id) return;
  const shopifyOrderId = String(id);
  if (!(await collection("removed_orders").findOne({ shopifyOrderId }))) await collection("removed_orders").insertOne({ shopifyOrderId });
  const orders = collection("orders");
  for (let o; (o = await orders.findOne({ shopifyOrderId })); ) {
    await orders.deleteOne({ _id: o._id });
    await audit(SHOPIFY_ACTOR, { action: "delete", resource: "orders", target: { id: o._id, label: o.orderNumber }, summary: `Shopify order ${o.orderNumber} was deleted in Shopify` });
  }
}

/** A parcel moved: update its courier details, and the order once everything has arrived. */
async function saveShipment(f) {
  const orders = collection("orders");
  const order = await orders.findOne({ shopifyOrderId: String(f.order_id) });
  if (!order) return;
  const others = (order.shipments ?? []).filter((s) => s.id !== String(f.id));
  const shipments = f.status === "cancelled" ? others : [...others, toShipment(f)];
  const arrived = order.status === "shipped" && shipments.length > 0 && shipments.every((s) => s.status === "delivered");
  await orders.updateOne({ _id: order._id }, { shipments, ...(arrived && { status: "delivered", timeline: [...(order.timeline ?? []), { status: "delivered", at: new Date().toISOString() }] }) });
}

async function saveOrder(payload, topic, again = false) {
  if (await collection("removed_orders").findOne({ shopifyOrderId: String(payload.id) })) return;
  const products = await collection("products").find({});
  const bySku = new Map(products.flatMap((p) => p.variants.map((v) => [String(v.sku).toLowerCase(), p.slug])));
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p.slug]));
  const next = toOrder(payload, { slugFor: (l) => bySku.get(String(l.sku ?? "").toLowerCase()) ?? byName.get(String(l.title ?? "").toLowerCase()) ?? null });

  // Link it to the shopper's account: the id we put on the cart, else the confirmed mobile number. An email, or
  // a number nobody confirmed, isn't enough: anyone can type somebody else's, and would then see their name and address.
  let userId = null;
  const buyer = next.linkedUserId; // signed in here when they went to pay
  if (next.linkedUserId) userId = (await collection("users").findOne({ _id: next.linkedUserId }))?._id ?? null;
  const phone = cleanPhone(next.customer.phone);
  if (!userId && phone) userId = (await collection("users").findOne({ phone, phoneVerified: true }))?._id ?? null;
  delete next.linkedUserId;
  next.userId = userId;

  const orders = collection("orders");
  const existing = await orders.findOne({ shopifyOrderId: next.shopifyOrderId });
  const at = new Date().toISOString();
  if (!existing) {
    // the _id comes from Shopify's, so the database itself refuses a second copy, also when two servers run at once
    let order;
    try {
      order = await orders.insertOne({ _id: `shopify-${next.shopifyOrderId}`, ...next, timeline: [{ status: next.status, at: next.createdAt }] });
    } catch (err) {
      if (err.code === 11000 && !again) return saveOrder(payload, topic, true);
      throw err;
    }
    await audit(SHOPIFY_ACTOR, {
      action: "create",
      resource: "orders",
      target: { id: order._id, label: order.orderNumber },
      summary: `Shopify order ${order.orderNumber} - ₹${order.total} (${order.financialStatus ?? "pending"})`,
    });
    // An address typed on the payment page is kept too. Only with the first message, so one the
    // customer removes later doesn't come back, and never for an account that was only matched.
    const to = payload.shipping_address;
    if (to && buyer && buyer === userId) {
      await saveAddress(userId, { name: to.name || next.customer.name, phone: to.phone, line1: to.address1, line2: to.address2, city: to.city, state: to.province, pincode: to.zip }, { fromOrder: true }).catch(() => {});
    }
  } else {
    // messages can arrive out of order: an older one must not undo a newer one
    if (existing.shopifyUpdatedAt && next.shopifyUpdatedAt && next.shopifyUpdatedAt < existing.shopifyUpdatedAt) return;
    // marked delivered by hand, or by the courier's own message
    if (next.status === "shipped" && existing.status === "delivered") next.status = "delivered";
    next.userId ??= existing.userId;
    next.shipments = next.shipments.map((s) => ({ ...s, status: s.status ?? existing.shipments?.find((x) => x.id === s.id)?.status ?? null }));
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
}

export default router;
