// Shopify Storefront API integration.
//
// When SHOPIFY_STORE_DOMAIN and a Storefront token are set, checkout hands the cart to
// Shopify: we create a Shopify cart and send the shopper to its hosted checkout, so the
// payment and the order live in the Shopify admin. Shopify then notifies us through a
// webhook and we keep a copy of the order (for "My orders", the admin panel and the log).
// With nothing configured, the site keeps its own checkout.
import { createHmac, timingSafeEqual } from "node:crypto";
import { orderNumberFor } from "./orders.js";

const env = (k) => (process.env[k] ?? "").trim();

export function shopifyConfig() {
  const raw = env("SHOPIFY_STORE_DOMAIN");
  const publicToken = env("SHOPIFY_STOREFRONT_TOKEN");
  const privateToken = env("SHOPIFY_STOREFRONT_PRIVATE_TOKEN");
  if (!raw || !(publicToken || privateToken)) return null;
  // "mirasha.myshopify.com", "https://mirasha.myshopify.com/" or (for tests) a full http URL
  const base = /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, "") : `https://${raw.replace(/\/+$/, "")}`;
  return {
    base,
    version: env("SHOPIFY_API_VERSION") || "2026-10",
    // A private token is preferred server-side (higher limits, never sent to the browser).
    headers: privateToken ? { "Shopify-Storefront-Private-Token": privateToken } : { "X-Shopify-Storefront-Access-Token": publicToken },
    webhookSecret: env("SHOPIFY_WEBHOOK_SECRET"),
  };
}

export const shopifyEnabled = () => shopifyConfig() !== null;

const fail = (status, message) => Object.assign(new Error(message), { status });

async function gql(query, variables = {}) {
  const cfg = shopifyConfig();
  if (!cfg) throw fail(503, "Shopify is not configured");
  let res;
  try {
    res = await fetch(`${cfg.base}/api/${cfg.version}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...cfg.headers },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    console.error("[shopify] request failed:", err.message);
    throw fail(502, "We couldn't reach the payment page right now. Please try again in a moment.");
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.errors) {
    console.error("[shopify] error", res.status, JSON.stringify(body?.errors ?? body)?.slice(0, 500));
    throw fail(502, "The payment page couldn't be prepared. Please try again, or message us on WhatsApp.");
  }
  return body.data;
}

// ---------- matching our products to Shopify variants ----------
// A product matches by its slug = the Shopify product handle. Its sizes match by, in order:
// an explicit shopifyVariantId on our variant, the same SKU, the same title as our size label,
// or the only variant when the Shopify product has just one.

const cache = new Map(); // handle -> { at, product }
const CACHE_MS = 5 * 60 * 1000;

async function shopifyProducts(handles) {
  const now = Date.now();
  const missing = handles.filter((h) => !(cache.get(h)?.at > now - CACHE_MS));
  if (missing.length) {
    const fields = missing
      .map((h, i) => `p${i}: product(handle: ${JSON.stringify(h)}) { handle title variants(first: 100) { nodes { id sku title availableForSale } } }`)
      .join("\n");
    const data = await gql(`query { ${fields} }`);
    missing.forEach((h, i) => cache.set(h, { at: now, product: data[`p${i}`] ?? null }));
  }
  return new Map(handles.map((h) => [h, cache.get(h).product]));
}

/** Forget what we know about a product after changing it in Shopify. */
export const clearShopifyCache = (handle) => cache.delete(handle);

/** Which of these handles the website can actually sell (published to its sales channel). */
export async function visibleHandles(handles) {
  const seen = new Set();
  for (let i = 0; i < handles.length; i += 20) {
    const part = handles.slice(i, i + 20);
    const data = await gql(`query { ${part.map((h, j) => `p${j}: product(handle: ${JSON.stringify(h)}) { id }`).join(" ")} }`);
    part.forEach((h, j) => data[`p${j}`] && seen.add(h));
  }
  return seen;
}

const norm = (s) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

export async function matchVariants(lines, ourProducts) {
  const found = await shopifyProducts([...new Set(lines.map((l) => l.slug))]);
  return lines.map((line) => {
    const ours = ourProducts.find((p) => p.slug === line.slug);
    const ourVariant = ours?.variants.find((v) => v.sku === line.sku);
    if (ourVariant?.shopifyVariantId) return { ...line, merchandiseId: ourVariant.shopifyVariantId };
    const sp = found.get(line.slug);
    if (!sp) throw fail(409, `${line.name} isn't available for online payment yet. Please message us on WhatsApp to order it.`);
    const nodes = sp.variants.nodes;
    const v =
      nodes.find((n) => n.sku && norm(n.sku) === norm(line.sku)) ??
      nodes.find((n) => norm(n.title) === norm(line.label)) ??
      (nodes.length === 1 ? nodes[0] : null);
    if (!v) throw fail(409, `${line.name} (${line.label}) isn't available for online payment yet. Please message us on WhatsApp.`);
    if (!v.availableForSale) throw fail(409, `${line.name} (${line.label}) is out of stock right now.`);
    return { ...line, merchandiseId: v.id };
  });
}

// ---------- checkout ----------

const CART_CREATE = `
mutation cartCreate($input: CartInput!) {
  cartCreate(input: $input) {
    cart { id checkoutUrl discountCodes { code applicable } cost { totalAmount { amount currencyCode } } }
    userErrors { field message }
    warnings { code message }
  }
}`;

// Shopify's codes for Indian states
const STATE_CODES = {
  "andaman and nicobar islands": "AN", "andhra pradesh": "AP", "arunachal pradesh": "AR", assam: "AS", bihar: "BR", chandigarh: "CH", chhattisgarh: "CG",
  "dadra and nagar haveli": "DN", "daman and diu": "DD", delhi: "DL", goa: "GA", gujarat: "GJ", haryana: "HR", "himachal pradesh": "HP", "jammu and kashmir": "JK",
  jharkhand: "JH", karnataka: "KA", kerala: "KL", ladakh: "LA", lakshadweep: "LD", "madhya pradesh": "MP", maharashtra: "MH", manipur: "MN", meghalaya: "ML",
  mizoram: "MZ", nagaland: "NL", odisha: "OR", puducherry: "PY", punjab: "PB", rajasthan: "RJ", sikkim: "SK", "tamil nadu": "TN", telangana: "TS",
  tripura: "TR", "uttar pradesh": "UP", uttarakhand: "UK", "west bengal": "WB",
};

const e164 = (phone) => `+91${String(phone).replace(/\D/g, "").slice(-10)}`;

function deliveryAddress(a, user) {
  const [firstName, ...rest] = String(a.name || user.name).trim().split(/\s+/);
  const phone = a.phone || user.phone;
  return {
    firstName, lastName: rest.join(" "), address1: a.line1, address2: a.line2 || "", city: a.city, zip: a.pincode, countryCode: "IN",
    ...(STATE_CODES[norm(a.state)] && { provinceCode: STATE_CODES[norm(a.state)] }),
    ...(phone && { phone: e164(phone) }),
  };
}

/** Creates a Shopify cart for these lines and returns its hosted checkout URL. */
export async function createShopifyCheckout({ lines, user, couponCode, address }) {
  const input = {
    lines: lines.map((l) => ({ merchandiseId: l.merchandiseId, quantity: l.quantity })),
    buyerIdentity: {
      email: user.email,
      countryCode: "IN",
      ...(user.phone ? { phone: e164(user.phone) } : {}),
    },
    // Ties the Shopify order back to the account on our site (read again in the webhook).
    attributes: [{ key: "mirasha_user_id", value: String(user._id) }],
    ...(couponCode ? { discountCodes: [String(couponCode).trim().toUpperCase()] } : {}),
  };
  const withAddress = address && { ...input, delivery: { addresses: [{ selected: true, oneTimeUse: true, address: { deliveryAddress: deliveryAddress(address, user) } }] } };
  let { cartCreate } = await gql(CART_CREATE, { input: withAddress || input });
  if (withAddress && (cartCreate.userErrors?.length || !cartCreate.cart)) {
    // an address Shopify doesn't accept must not stop the sale: it can be typed on the payment page
    console.error("[shopify] saved address not accepted:", cartCreate.userErrors?.[0]?.message);
    ({ cartCreate } = await gql(CART_CREATE, { input }));
  }
  if (cartCreate.userErrors?.length) {
    console.error("[shopify] cartCreate userErrors", cartCreate.userErrors);
    throw fail(400, cartCreate.userErrors[0].message);
  }
  const cart = cartCreate.cart;
  const bad = cart.discountCodes?.find((d) => !d.applicable);
  if (bad) throw fail(400, `The code ${bad.code} can't be used on this order.`);
  return { checkoutUrl: cart.checkoutUrl, cartId: cart.id, total: cart.cost?.totalAmount };
}

// ---------- policies ----------

/** { privacy, refund, shipping, terms }: { title, body (HTML) } or null. Empty when Shopify can't be reached. */
export async function shopPolicies() {
  if (!shopifyEnabled()) return {};
  try {
    const { shop } = await gql(`query policies { shop { privacy: privacyPolicy { title body } refund: refundPolicy { title body } shipping: shippingPolicy { title body } terms: termsOfService { title body } } }`);
    return shop;
  } catch {
    return {};
  }
}

// ---------- webhooks ----------

export function verifyWebhook(rawBody, hmacHeader) {
  if (!hmacHeader) return false;
  const given = Buffer.from(String(hmacHeader), "base64");
  // Webhooks made in the Shopify admin are signed with the store's secret, the ones our app
  // registers with the app's client secret.
  return [env("SHOPIFY_WEBHOOK_SECRET"), env("SHOPIFY_CLIENT_SECRET")].filter(Boolean).some((secret) => {
    const expected = createHmac("sha256", secret).update(rawBody).digest();
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

const money = (v) => Math.round(Number(v ?? 0));

const webLink = (u) => (/^https?:\/\//i.test(u ?? "") ? u : null);

/** One parcel, from a Shopify fulfillment. */
export const toShipment = (f) => ({
  id: String(f.id),
  company: f.tracking_company ?? "",
  number: f.tracking_number ?? f.tracking_numbers?.[0] ?? "",
  url: webLink(f.tracking_url ?? f.tracking_urls?.[0]),
  status: f.shipment_status ?? null, // in_transit, out_for_delivery, delivered, ...
  at: f.created_at ? new Date(f.created_at).toISOString() : null,
});
const shipmentsOf = (o) => (o.fulfillments ?? []).filter((f) => !["cancelled", "error", "failure"].includes(f.status)).map(toShipment);

/** Our order status for a Shopify order payload. */
export function statusOf(o) {
  if (o.cancelled_at) return o.financial_status === "refunded" ? "refunded" : "cancelled";
  if (o.financial_status === "refunded") return "refunded";
  if (o.fulfillment_status === "fulfilled") {
    const sent = shipmentsOf(o);
    return sent.length && sent.every((s) => s.status === "delivered") ? "delivered" : "shipped";
  }
  if (["paid", "partially_refunded"].includes(o.financial_status)) return o.fulfillment_status === "partial" ? "processing" : "paid";
  return "pending_payment"; // pending (e.g. cash on delivery), authorized, ...
}

/** Converts a Shopify order webhook payload into our order document (without _id). */
export function toOrder(o, { slugFor } = {}) {
  const cfg = shopifyConfig();
  const addr = o.shipping_address ?? o.billing_address ?? {};
  const attrs = Object.fromEntries((o.note_attributes ?? []).map((a) => [a.name, a.value]));
  const items = (o.line_items ?? []).map((l) => ({
    slug: slugFor?.(l) ?? null,
    name: l.title,
    sku: l.sku || String(l.variant_id ?? ""),
    label: l.variant_title || "",
    unitPrice: money(l.price),
    quantity: l.quantity,
    lineTotal: money(l.price) * l.quantity,
  }));
  const codes = o.discount_codes ?? [];
  return {
    source: "shopify",
    shopifyOrderId: String(o.id),
    orderNumber: o.order_number ? orderNumberFor(o.order_number) : o.name,
    shopifyNumber: o.name || `#${o.order_number}`, // what Shopify shows on its payment page and in its emails
    shopifyUpdatedAt: o.updated_at ? new Date(o.updated_at).toISOString() : null,
    shipments: shipmentsOf(o),
    items,
    subtotal: money(o.current_subtotal_price ?? o.subtotal_price),
    discount: money(o.current_total_discounts ?? o.total_discounts),
    coupon: codes[0] ? { code: codes[0].code, description: "" } : null,
    shipping: money(o.total_shipping_price_set?.shop_money?.amount ?? (o.shipping_lines ?? []).reduce((s, l) => s + Number(l.price ?? 0), 0)),
    total: money(o.current_total_price ?? o.total_price),
    currency: o.currency || "INR",
    customer: {
      name: [o.customer?.first_name, o.customer?.last_name].filter(Boolean).join(" ") || addr.name || "",
      email: o.email || o.customer?.email || "",
      phone: o.phone || addr.phone || o.customer?.phone || "",
    },
    shippingAddress: { line1: addr.address1 ?? "", line2: addr.address2 ?? "", city: addr.city ?? "", state: addr.province ?? "", pincode: addr.zip ?? "" },
    paymentGateway: (o.payment_gateway_names ?? []).join(", "),
    // opens the order in the Shopify admin (redirects to admin.shopify.com)
    shopifyAdminUrl: cfg && /myshopify\.com$/i.test(cfg.base) ? `${cfg.base}/admin/orders/${o.id}` : null,
    financialStatus: o.financial_status ?? null,
    fulfillmentStatus: o.fulfillment_status ?? null,
    linkedUserId: attrs.mirasha_user_id ?? null,
    status: statusOf(o),
    createdAt: o.created_at ? new Date(o.created_at).toISOString() : new Date().toISOString(),
  };
}
