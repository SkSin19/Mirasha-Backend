// Helpers for orders, shared by the webhook, the account page and the admin panel.
import { collection } from "./store/index.js";
import { cleanPhone } from "./otp.js";

const pad = (n) => `MW${String(n).padStart(5, "0")}`;

/**
 * Our order number for a Shopify order. Shopify counts from 1001, so #1001 is MW00001. It is
 * worked out from Shopify's number, so both always point at the same order and the same rule can
 * be used inside Shopify's emails.
 */
export const orderNumberFor = (shopifyNumber) => pad(shopifyNumber > 1000 ? shopifyNumber - 1000 : shopifyNumber);

export async function nextOrderNumber() {
  const orders = collection("orders");
  let n = (await orders.count({})) + 1;
  while (await orders.findOne({ orderNumber: pad(n) })) n++;
  return pad(n);
}

/** Orders saved before we had our own numbers. */
export async function renumberOrders() {
  const orders = collection("orders");
  for (const o of await orders.find({ source: "shopify" })) {
    const n = Number(/^#?(\d+)$/.exec(String(o.orderNumber))?.[1]);
    if (n) await orders.updateOne({ _id: o._id }, { orderNumber: orderNumberFor(n), shopifyNumber: `#${n}` });
  }
}

const canCancel = (o) => ["pending_payment", "paid", "processing"].includes(o.status) && o.fulfillmentStatus !== "partial";
const canReturn = (o) => o.status === "delivered" || o.status === "shipped";

export const REQUEST_TYPES = { cancel: canCancel, return: canReturn, help: () => true };

/** An order as its customer may see it: no admin links, notes or staff emails. */
export async function publicOrder(o, products) {
  const find = (i) => products.find((p) => p.slug === i.slug);
  return {
    _id: o._id,
    orderNumber: o.orderNumber,
    paymentReference: o.shopifyNumber ?? null,
    status: o.status,
    createdAt: o.createdAt,
    items: (o.items ?? []).map((i) => {
      const p = find(i);
      return { ...i, image: p?.images?.[0] ?? null, available: Boolean(p && p.isActive !== false && p.variants.some((v) => v.sku === i.sku && v.stock > 0)) };
    }),
    subtotal: o.subtotal,
    discount: o.discount ?? 0,
    coupon: o.coupon ? { code: o.coupon.code } : null,
    shipping: o.shipping ?? 0,
    total: o.total,
    customer: o.customer,
    shippingAddress: o.shippingAddress,
    payment: { method: o.paymentGateway || null, status: o.financialStatus ?? (o.status === "pending_payment" ? "pending" : "paid") },
    shipments: o.shipments?.length ? o.shipments : o.trackingNumber ? [{ company: "", number: o.trackingNumber, url: null, status: null }] : [],
    timeline: (o.timeline ?? []).map(({ status, at }) => ({ status, at })),
    requests: (o.requests ?? []).map(({ id, type, reason, message, status, reply, at }) => ({ id, type, reason, message, status, reply: reply ?? "", at })),
    can: { cancel: canCancel(o), return: canReturn(o) },
  };
}

/** Gives a customer the orders placed with their confirmed mobile number before they had an account. */
export async function claimOrders(user) {
  if (!user.phoneVerified || !user.phone) return;
  const orders = collection("orders");
  for (const o of await orders.find({ userId: null })) if (cleanPhone(o.customer?.phone) === user.phone) await orders.updateOne({ _id: o._id }, { userId: user._id });
}

/** Name, email and address from the latest order with this mobile number. */
export async function detailsForPhone(phone) {
  const o = (await collection("orders").find({}, { sort: { createdAt: -1 } })).find((x) => cleanPhone(x.customer?.phone) === phone);
  if (!o) return null;
  const a = o.shippingAddress;
  return { name: o.customer?.name ?? "", email: o.customer?.email ?? "", address: a?.line1 ? { line1: a.line1, line2: a.line2 ?? "", city: a.city ?? "", state: a.state ?? "", pincode: a.pincode ?? "" } : null };
}
