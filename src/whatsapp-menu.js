// What the WhatsApp bot can say: the menu, product lists, product cards, offers, orders and help.
// Each function returns one message: { text, image?, list?, buttons?, link?, footer? }. How it is
// sent is in ./whatsapp.js. One tap = one message, because Meta charges per message after the first
// 1,000 of a month.
import { collection } from "./store/index.js";
import { siteGuide } from "./ai/site-guide.js";
import { orderText } from "./ai/basic.js";
import { orderFacts } from "./ai/tools.js";
import { isOrder, ordersOf } from "./orders.js";
import { getProduct, listCategories, listProducts } from "./repositories/productRepo.js";

export const site = () => (process.env.PUBLIC_SITE_URL || "https://www.mirasha.in").trim().replace(/\/+$/, "");
const page = (path) => (/^https?:\/\//.test(path) ? path : `${site()}${path}`);
const rupees = (n) => `₹${Number(n ?? 0).toLocaleString("en-IN")}`;
/** WhatsApp refuses a whole message when one label is too long. */
export const short = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};
const sentence = (s) => (String(s ?? "").trim() ? `${String(s).trim().replace(/[.;]$/, "")}.` : "");
const UNFINISHED = /\((placeholder|to be confirmed)\)|to be (added|confirmed)/i;

const MENU = { id: "menu", title: "Main menu" };
const PERSON = { id: "person", title: "Talk to a person" };
export const HINT = "Send menu to see all options";
const NOT_MEDICINE = "Not intended to diagnose, treat, cure or prevent any disease. Ask a doctor first if you are pregnant, breastfeeding, taking medicine or unwell.";

const NEEDS = [
  ["Energy and stamina", "energy stamina"], ["Better sleep", "better sleep"], ["Hair fall and growth", "hair fall"], ["Glowing skin", "glowing skin"], ["Digestion and gut", "digestion"],
  ["Immunity", "immunity"], ["Stress and calm", "stress relax"], ["Weight and metabolism", "metabolism"], ["Daily vitamins", "vitamins"],
];
// topic -> the entry of ./ai/site-guide.js that answers it
const TOPICS = [
  ["delivery", "Delivery", "Areas, charges and time", "Shipping policy"], ["returns", "Returns and refunds", "What can be returned, and how", "Returns and refunds policy"], ["cancel", "Cancel an order", "Until it has been shipped", "Cancelling an order"],
  ["damaged", "Damaged or wrong item", "We replace it", "Returning or replacing"], ["payment", "Payment", "Ways to pay, and safety", "Payment methods"], ["coupons", "Coupons", "Where to find and use them", "Coupons and offers"],
  ["ordering", "How to order", "Step by step", "How to place an order"], ["account", "Account and sign-in", "Password, details, addresses", "Creating an account"],
];

export function menu(name = "") {
  return {
    text: `Namaste${name ? ` ${name}` : ""}! I'm Mira, the automated assistant of *Mirasha*.\n\nTap the button to choose, or just type your question in English, Hindi or Hinglish.`,
    list: {
      button: "See options",
      sections: [
        { title: "Products", rows: [
          { id: "shop", title: "Shop products", description: "All categories, with prices" },
          { id: "needs", title: "Help me choose", description: "Sleep, energy, hair, skin, digestion..." },
          { id: "best", title: "Bestsellers", description: "What customers order most" },
          { id: "offers", title: "Offers and coupons", description: "Current deals and codes" },
        ] },
        { title: "Orders and help", rows: [
          { id: "orders", title: "Track my order", description: "Orders placed with this number" },
          { id: "help", title: "Delivery, returns, more", description: "Payment, cancelling, coupons" },
          { id: "ask", title: "Ask a question", description: "About products, use, ingredients" },
          { id: "person", title: "Talk to a person", description: "Our team reads this chat" },
        ] },
      ],
    },
  };
}

/** Up to 10 rows fit in a list, so long ones get a "More" row. The last row always leads back to the menu. */
function rows(all, start, moreId) {
  const last = all.length - start <= 9;
  const shown = all.slice(start, start + (last ? 9 : 8));
  return [...shown, ...(last ? [] : [{ id: moreId(start + 8), title: "More", description: `${all.length - start - 8} more` }]), { ...MENU, description: "All options" }];
}

const priceLine = (p) => {
  const [v] = p.variants;
  const stock = p.variants.some((x) => x.stock > 0) ? "" : ", out of stock";
  return `${p.variants.length > 1 ? "from " : ""}${rupees(Math.min(...p.variants.map((x) => x.price)))}${v.mrp > v.price && p.variants.length === 1 ? ` (MRP ${rupees(v.mrp)})` : ""}${stock}`;
};
const productRow = (p) => ({ id: `p:${p.slug}`, title: p.name, description: `${priceLine(p)} - ${p.tagline ?? ""}` });

export async function categories(start = 0) {
  const all = (await listCategories()).map((c) => ({ id: `c:${c.slug}`, title: c.name, description: `${c.count} ${c.count === 1 ? "product" : "products"}${c.description ? ` - ${c.description}` : ""}` }));
  if (!all.length) return productList("Our products", await listProducts(), start, "all");
  return { text: "*Shop by category*\nWhat would you like to see?", footer: HINT, list: { button: "Categories", sections: [{ title: "Categories", rows: rows(all, start, (n) => `shop:${n}`) }] } };
}

function productList(title, products, start, back) {
  if (!products.length) return { text: "Nothing fits that right now. Would you like to see everything?", buttons: [{ id: "shop", title: "Shop products" }, PERSON, MENU] };
  return { text: `*${title}*\n${products.length} ${products.length === 1 ? "product" : "products"}. Tap to choose one.`, footer: HINT, list: { button: "See products", sections: [{ title, rows: rows(products.map(productRow), start, (n) => `${back}:${n}`) }] } };
}

export async function category(slug, start = 0) {
  const c = (await listCategories()).find((x) => x.slug === slug);
  return c ? productList(c.name, await listProducts({ category: slug }), start, `c:${slug}`) : categories();
}
export const needs = () => ({ text: "*What would you like support with?*\nThese are wellness products, not medicines.", footer: HINT, list: { button: "Choose", sections: [{ title: "I'm looking for", rows: rows(NEEDS.map(([title], i) => ({ id: `n:${i}`, title })), 0) }] } });
export async function need(i, start = 0) {
  const n = NEEDS[i];
  return n ? productList(n[0], await listProducts({ q: n[1] }), start, `n:${i}`) : needs();
}
export async function best(start = 0) {
  const marked = await listProducts({ bestseller: true });
  return productList("Bestsellers", marked.length ? marked : await listProducts({ home: true }), start, "best");
}

const photo = (p) => {
  const src = p.images?.[0];
  return src && !/\.(svg|avif|webp|gif)$/i.test(src) ? page(src) : null; // WhatsApp shows JPG and PNG only
};

export async function product(slug) {
  const p = await getProduct(slug);
  if (!p) return categories();
  const sizes = p.variants.map((v) => `${v.label ? `${v.label}: ` : ""}*${rupees(v.price)}*${v.mrp > v.price ? ` (MRP ~${rupees(v.mrp)}~)` : ""}${v.stock > 0 ? "" : " - out of stock"}`);
  const parts = (p.components ?? []).map((c) => `• ${c.quantity > 1 ? `${c.quantity} x ` : ""}${c.name}${c.label ? ` (${c.label})` : ""}`);
  const good = (p.benefits ?? []).slice(0, 3).map((b) => `• ${b}`);
  const text = [
    [`*${p.name}*`, p.tagline].filter(Boolean).join("\n"),
    sizes.join("\n"),
    parts.length ? `In this combo:\n${parts.join("\n")}` : good.join("\n"),
    p.reviewCount > 0 ? `★ ${p.rating} from ${p.reviewCount} ${p.reviewCount === 1 ? "review" : "reviews"}` : "",
    `Buy here: ${page(`/products/${p.slug}`)}`,
  ].filter(Boolean).join("\n\n");
  return { text, image: photo(p), buttons: [{ id: `u:${p.slug}`, title: "How to use" }, { id: `c:${p.category}`, title: "Similar products" }, MENU] };
}

export async function howToUse(slug) {
  const p = await getProduct(slug);
  if (!p) return categories();
  const facts = (p.keyIngredients ?? []).map((i) => i.name).join(", ");
  const text = [
    `*${p.name}*`,
    [p.dosage, p.howToUse].map(sentence).filter(Boolean).join(" ") || "How to use it is printed on the pack.",
    facts && `*Key ingredients:* ${facts}`,
    (p.precautions ?? []).length ? `*Please note:* ${p.precautions.map(sentence).join(" ")}` : "",
    p.storage && !UNFINISHED.test(p.storage) ? `*Storage:* ${sentence(p.storage)}` : "",
    NOT_MEDICINE,
  ].filter(Boolean).join("\n\n");
  return { text, link: { title: "View and buy", url: page(`/products/${p.slug}`) }, footer: HINT };
}

export async function offers() {
  const [list, coupons] = await Promise.all([collection("offers").find({ active: true }), collection("coupons").find({ active: true })]);
  const codes = coupons.filter((c) => !c.hidden);
  const shown = new Set(codes.map((c) => c.code));
  const lines = [
    ...list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).filter((o) => !shown.has(o.code)).slice(0, 6).map((o) => `• ${o.title}${o.detail ? ` - ${o.detail}` : ""}${o.code ? ` (code *${o.code}*)` : ""}`),
    ...codes.slice(0, 8).map((c) => `• *${c.code}*: ${c.description || (c.type === "percent" ? `${c.value}% off` : `${rupees(c.value)} off`)}${c.minOrder ? `, on orders from ${rupees(c.minOrder)}` : ""}${c.firstOrderOnly ? ", first order only" : ""}`),
  ];
  return lines.length
    ? { text: `*Offers and coupons*\n\n${lines.join("\n")}\n\nEnter a code in the cart at ${page("/cart")}. One coupon per order.`, buttons: [{ id: "c:combos", title: "See combos" }, { id: "shop", title: "Shop products" }, MENU] }
    : { text: "There are no offers right now. Combos cost less than buying the products one by one.", buttons: [{ id: "c:combos", title: "See combos" }, { id: "shop", title: "Shop products" }, MENU] };
}

export async function orders(user, start = 0) {
  const mine = await ordersOf(user);
  if (!mine.length) return { text: `I can't find an order placed with this WhatsApp number.\n\nIf you used another number, sign in to see it: ${page("/account#orders")}`, buttons: [{ id: "shop", title: "Shop products" }, PERSON, MENU] };
  if (mine.length === 1) return order(user, mine[0].orderNumber);
  const list = await Promise.all(mine.slice(0, 40).map(async (o) => {
    const f = await orderFacts(o);
    return { id: `o:${o.orderNumber}`, title: `Order ${o.orderNumber}`, description: `${f.placed_on}, ${rupees(f.total)} - ${f.status}` };
  }));
  return { text: `*Your orders*\n${mine.length} orders with this number. Tap to choose one.`, footer: HINT, list: { button: "See orders", sections: [{ title: "Newest first", rows: rows(list, start, (n) => `orders:${n}`) }] } };
}

export async function order(user, number) {
  const o = (await ordersOf(user)).find((x) => isOrder(x, number));
  if (!o) return { text: "I can't find an order with this number for your WhatsApp number.", buttons: [{ id: "orders", title: "My orders" }, PERSON, MENU] };
  const f = await orderFacts(o);
  const url = o.shipments?.findLast((s) => /^https?:\/\//.test(s.url ?? ""))?.url;
  const can = [f.can_ask_to_cancel && "cancel it", f.can_ask_to_return && "return it"].filter(Boolean).join(" or ");
  const text = `${plain(orderText(f))}${can ? `\n\nTo ${can}, open the order at ${page("/account#orders")}` : ""}`;
  return url ? { text, link: { title: "Track parcel", url }, footer: HINT } : { text, buttons: [{ id: "help", title: "Help with an order" }, PERSON, MENU] };
}

export const help = () => ({ text: "*How can I help?*", footer: HINT, list: { button: "Choose a topic", sections: [{ title: "Help", rows: [...TOPICS.map(([id, title, description]) => ({ id: `h:${id}`, title, description })), PERSON, MENU] }] } });

export async function topic(id) {
  const t = TOPICS.find((x) => x[0] === id);
  const entry = t && (await siteGuide()).find((g) => g.title.startsWith(t[3]));
  return entry ? { text: `*${t[1]}*\n\n${entry.text}`, buttons: [{ id: "help", title: "Other topics" }, PERSON, MENU] } : help();
}

export const askAway = () => ({ text: "Type your question and I'll answer it. For example:\n• Which gummies help with sleep?\n• Shilajit resin kaise use karein?\n• What is in the hair care combo?", footer: HINT });

export async function person() {
  const s = (await collection("settings").findOne({ key: "site" })) ?? {};
  const other = [s.supportEmail && `email ${s.supportEmail}`, `the contact page ${page("/contact")}`].filter(Boolean).join(" or ");
  return { text: `Thank you, our team will answer you in this chat.${s.supportHours ? ` Hours: ${s.supportHours}.` : ""} Please write your question here, with your order number if it is about an order.\n\nYou can also use ${other}.\n\nI won't answer in the meantime. Send *menu* to bring me back.` };
}

/** The website's writing style in WhatsApp's: [words](/page) becomes the address, **bold** becomes *bold*. */
export const plain = (text) =>
  String(text ?? "")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_all, label, url) => (/^(\/(?!\/)|https:\/\/)/.test(url) ? `${label}: ${page(url)}` : label))
    .replace(/\*\*([^*]+)\*\*/g, "*$1*")
    .replace(/^[-*] /gm, "• ");

/** Mira's own answer (./ai/mira.js) as one message. */
export function reply({ text, buttons }) {
  const toPerson = buttons.some((b) => /^https:\/\/wa\.me\//.test(b.url));
  const links = buttons.filter((b) => !/^https:\/\/wa\.me\//.test(b.url)).map((b) => ({ title: b.label, url: page(b.url) }));
  const body = plain(text);
  if (links.length === 1 && !toPerson && body.length <= 1000) return { text: body, link: links[0], footer: HINT };
  return { text: [body, links.map((l) => `${l.title}: ${l.url}`).join("\n")].filter(Boolean).join("\n\n"), buttons: [...(toPerson ? [PERSON] : []), MENU] };
}
