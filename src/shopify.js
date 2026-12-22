// Shopify Storefront API integration.
//
// When SHOPIFY_STORE_DOMAIN and a Storefront token are set, checkout hands the cart to
// Shopify: we create a Shopify cart and send the shopper to its hosted checkout, so the
// payment and the order live in the Shopify admin. Shopify then notifies us through a
// webhook and we keep a copy of the order (for "My orders", the admin panel and the log).
// With nothing configured, the site keeps its own checkout.
import { createHmac, timingSafeEqual } from "node:crypto";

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

// The store linked from the site's header and footer ("Shopify ↗").
export const DEFAULT_STORE_URL = "https://fkrh0f-ny.myshopify.com";
const OLD_PLACEHOLDER = /^https?:\/\/mirasha\.myshopify\.com\/?$/i;

/**
 * Public link to the Shopify store: the admin's setting when it's a real store, otherwise the
 * store from SHOPIFY_STORE_DOMAIN, otherwise the default above.
 */
export function shopifyStoreUrl(setting) {
  const value = String(setting ?? "").trim();
  if (value && !OLD_PLACEHOLDER.test(value)) return value.replace(/\/+$/, "");
  const raw = env("SHOPIFY_STORE_DOMAIN").replace(/\/+$/, "");
  if (raw) return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  return DEFAULT_STORE_URL;
}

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

/** Creates a Shopify cart for these lines and returns its hosted checkout URL. */
export async function createShopifyCheckout({ lines, user, couponCode }) {
  const input = {
    lines: lines.map((l) => ({ merchandiseId: l.merchandiseId, quantity: l.quantity })),
    buyerIdentity: {
      email: user.email,
      countryCode: "IN",
      ...(user.phone ? { phone: `+91${String(user.phone).replace(/\D/g, "").slice(-10)}` } : {}),
    },
    // Ties the Shopify order back to the account on our site (read again in the webhook).
    attributes: [{ key: "mirasha_user_id", value: String(user._id) }],
    ...(couponCode ? { discountCodes: [String(couponCode).trim().toUpperCase()] } : {}),
  };
  const { cartCreate } = await gql(CART_CREATE, { input });
  if (cartCreate.userErrors?.length) {
    console.error("[shopify] cartCreate userErrors", cartCreate.userErrors);
    throw fail(400, cartCreate.userErrors[0].message);
  }
  const cart = cartCreate.cart;
  const bad = cart.discountCodes?.find((d) => !d.applicable);
  if (bad) throw fail(400, `The code ${bad.code} can't be used on this order.`);
  return { checkoutUrl: cart.checkoutUrl, cartId: cart.id, total: cart.cost?.totalAmount };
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

/** Our order status for a Shopify order payload. */
export function statusOf(o) {
  if (o.cancelled_at) return o.financial_status === "refunded" ? "refunded" : "cancelled";
  if (o.financial_status === "refunded") return "refunded";
  if (o.fulfillment_status === "fulfilled") return "shipped";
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
    orderNumber: o.name || `#${o.order_number}`,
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
