// Helpers for orders, shared by the webhook, the account page and the admin panel.
import { collection } from "./store/index.js";
import { cleanPhone } from "./otp.js";

/*
 * Order IDs: the same text in Shopify, in our database and on the website, always "#" and 8 characters.
 *
 * Shopify makes the ID: its own running number (from 1001, never reused) with the text typed under
 * Settings -> General -> Order ID in front. An order can't be renamed later, and no app can change that
 * text, so we take the ID over as it is. For the length to stay the same, the text gets shorter as the
 * number grows: #MW001001 ... #MW999999, #M1000000 ... #M9999999, #10000000 ... #99999999.
 */
const LENGTH = 8;
/** The text that belongs in front of this number in Shopify's settings. */
export function orderPrefix(n) {
  const digits = String(n).length;
  return `#${"MW".slice(0, Math.max(0, LENGTH - Math.max(6, digits)))}${"0".repeat(Math.max(0, 6 - digits))}`;
}

/** The ID of a Shopify order. Until the text is set there its name is just "#1017": then we add it ourselves. */
export function orderIdOf(name, number) {
  const given = String(name ?? "").trim();
  if (/[a-z]/i.test(given) || /^#\d{8,}$/.test(given)) return given;
  const n = Number(number) || Number(/\d+/.exec(given)?.[0]);
  return n ? orderPrefix(n) + n : given;
}

// Orders placed while no Shopify store is connected (on a developer's computer) have their own series,
// so they can never take an ID that Shopify gives out later.
const OWN = /^#MWT\d{5}$/;
export async function nextOrderNumber() {
  const orders = collection("orders");
  let n = 1;
  for (const o of await orders.find({})) if (OWN.test(o.orderNumber)) n = Math.max(n, Number(o.orderNumber.slice(4)) + 1);
  return `#MWT${String(n).padStart(5, "0")}`;
}

/** Gives orders saved with an earlier kind of number their ID. */
export async function renumberOrders() {
  const orders = collection("orders");
  for (const o of await orders.find({}, { sort: { createdAt: 1 } })) {
    if (o.source !== "shopify") {
      if (!OWN.test(o.orderNumber)) await orders.updateOne({ _id: o._id }, { orderNumber: await nextOrderNumber() });
      continue;
    }
    const name = o.shopifyNumber ?? o.orderNumber;
    const id = orderIdOf(name);
    if (id !== o.orderNumber || !o.shopifyNumber) await orders.updateOne({ _id: o._id }, { orderNumber: id, shopifyNumber: name });
  }
}

/** Is this the order someone means by "#MW001017", "mw 1017" or "1017"? */
export function isOrder(o, typed) {
  const parts = (v) => /^([A-Z]*)0*(\d+)$/.exec(String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, ""));
  const asked = parts(typed);
  if (!asked) return false;
  return [o.orderNumber, o.shopifyNumber].some((v) => {
    const own = parts(v);
    return own && own[2] === asked[2] && (!asked[1] || asked[1].includes("T") === own[1].includes("T"));
  });
}

/**
 * This person's orders, newest first: the ones on their account and, on WhatsApp, also the ones placed
 * with their number. WhatsApp vouches for that number (`provenPhone`); it is never taken from what someone types.
 */
export async function ordersOf(user) {
  if (!user) return [];
  if (!user.provenPhone) return collection("orders").find({ userId: user._id }, { sort: { createdAt: -1 } });
  return (await collection("orders").find({}, { sort: { createdAt: -1 } })).filter((o) => o.userId === user._id || cleanPhone(o.customer?.phone) === user.provenPhone);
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
    paymentReference: o.shopifyNumber && o.shopifyNumber !== o.orderNumber ? o.shopifyNumber : null,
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

/** Name, email and address from the latest order with this mobile number. Not from an order that somebody
 * placed with their own account, for example a gift to this number. */
export async function detailsForPhone(phone) {
  const o = (await collection("orders").find({}, { sort: { createdAt: -1 } })).find((x) => !x.userId && cleanPhone(x.customer?.phone) === phone);
  if (!o) return null;
  const a = o.shippingAddress;
  return { name: o.customer?.name ?? "", email: o.customer?.email ?? "", address: a?.line1 ? { line1: a.line1, line2: a.line2 ?? "", city: a.city ?? "", state: a.state ?? "", pincode: a.pincode ?? "" } : null };
}
