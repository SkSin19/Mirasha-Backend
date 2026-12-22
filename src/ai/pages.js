// Every button the assistant can show. The model only names a page; the address and the words on
// the button come from here, so it can never send anyone to a made-up or outside address.
import { collection } from "../store/index.js";
import { getProduct } from "../repositories/productRepo.js";
import { adminPath } from "../auth.js";

const OPEN = {
  home: ["Home page", "/"],
  shop: ["Shop all products", "/shop"],
  offers: ["See offers", "/offers"],
  journal: ["Read the Journal", "/blog"],
  cart: ["Open my cart", "/cart"],
  checkout: ["Go to checkout", "/checkout"],
  contact: ["Contact us", "/contact"],
  policy_shipping: ["Shipping & delivery", "/policies/shipping"],
  policy_returns: ["Returns & refunds", "/policies/returns"],
  policy_privacy: ["Privacy policy", "/policies/privacy"],
  policy_terms: ["Terms of use", "/policies/terms"],
};
// need a signed-in customer; anyone else gets a sign-in button that leads there
const ACCOUNT = {
  account: ["My account", "/account#overview"],
  orders: ["Your orders", "/account#orders"],
  requests: ["Returns & requests", "/account#requests"],
  addresses: ["My addresses", "/account#addresses"],
  saved: ["Saved for later", "/account#wishlist"],
  coupons: ["My coupons", "/account#coupons"],
  my_reviews: ["My reviews", "/account#reviews"],
  details: ["Personal details", "/account#profile"],
  security: ["Security & privacy", "/account#security"],
  help: ["Help", "/account#help"],
};
const ADMIN = { dashboard: "Dashboard", orders: "Orders", products: "Products", categories: "Categories", offers: "Offers", coupons: "Coupons", popup: "Popup", posts: "Journal", reviews: "Product reviews", customers: "Customers", subscribers: "Subscribers", assistant: "AI assistant", settings: "Settings", activity: "Activity log" };
const WITH_ID = ["product", "product_reviews", "category", "article", "order", "track_parcel"];

export const pagesFor = (role) => [...Object.keys(OPEN), ...Object.keys(ACCOUNT), "sign_in", "whatsapp", ...WITH_ID, ...(role === "admin" ? Object.keys(ADMIN).map((k) => `admin_${k}`) : [])];

const signIn = (next) => ({ label: "Sign in", url: `/login?next=${encodeURIComponent(next)}` });

/** One of this customer's own orders, by our number, the payment number, or just its digits. */
export async function ownOrder(user, number) {
  const n = String(number ?? "").trim().toUpperCase().replace(/^#/, "");
  if (!user || !n) return null;
  const mine = await collection("orders").find({ userId: user._id });
  const digits = /^\d+$/.test(n) ? n.replace(/^0+/, "") : null;
  return mine.find((o) => o.orderNumber === n || o.shopifyNumber === `#${n}`) ?? (digits && mine.find((o) => /^MW0*(\d+)$/.exec(o.orderNumber)?.[1] === digits)) ?? null;
}

/** { label, url } for a page this person may open, or null. */
export async function button({ page, id }, { user, role }) {
  const signedIn = role !== "guest";
  if (Object.hasOwn(OPEN, page)) return { label: OPEN[page][0], url: OPEN[page][1] };
  if (Object.hasOwn(ACCOUNT, page)) return signedIn ? { label: ACCOUNT[page][0], url: ACCOUNT[page][1] } : signIn(ACCOUNT[page][1]);
  if (page === "sign_in") return signedIn ? { label: "My account", url: "/account#overview" } : signIn("/account");
  if (page === "product" || page === "product_reviews") {
    const p = await getProduct(String(id ?? ""));
    return p && (page === "product" ? { label: p.name, url: `/products/${p.slug}` } : { label: `Reviews of ${p.name}`, url: `/products/${p.slug}#reviews` });
  }
  if (page === "category") {
    const c = await collection("categories").findOne({ slug: String(id ?? "") });
    return c && { label: `Shop ${c.name}`, url: `/shop?category=${encodeURIComponent(c.slug)}` };
  }
  if (page === "article") {
    const a = await collection("posts").findOne({ slug: String(id ?? ""), published: true });
    return a && { label: a.title, url: `/blog/${a.slug}` };
  }
  if (page === "order" || page === "track_parcel") {
    if (!signedIn) return signIn("/account#orders");
    const o = await ownOrder(user, id);
    if (!o) return null;
    if (page === "order") return { label: `Open order ${o.orderNumber}`, url: `/account/orders/${o._id}` };
    const url = o.shipments?.findLast((x) => /^https?:\/\//.test(x.url ?? ""))?.url;
    return url ? { label: "Track parcel", url } : { label: `Open order ${o.orderNumber}`, url: `/account/orders/${o._id}` };
  }
  if (page === "whatsapp") {
    const s = (await collection("settings").findOne({ key: "site" })) ?? {};
    const digits = String(s.whatsappNumber ?? "").replace(/\D/g, "");
    return digits ? { label: "WhatsApp us", url: `https://wa.me/${digits}${s.whatsappMessage ? `?text=${encodeURIComponent(s.whatsappMessage)}` : ""}` } : { label: "Contact us", url: "/contact" };
  }
  const tab = String(page).startsWith("admin_") ? page.slice(6) : "";
  if (role === "admin" && Object.hasOwn(ADMIN, tab) && adminPath()) return { label: `Admin: ${ADMIN[tab]}`, url: `/${adminPath()}?tab=${tab}` };
  return null;
}

export async function buttons(list, ctx, max = 4) {
  const made = [];
  for (const b of (Array.isArray(list) ? list : []).slice(0, 8)) {
    const x = b && typeof b === "object" ? await button(b, ctx) : null;
    if (x && !made.some((m) => m.url === x.url)) made.push(x);
  }
  return made.slice(0, max);
}
