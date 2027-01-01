// How the website is used: counts per Indian day, for the report in the admin panel. Nothing here is about one
// person: no address, no account, no cookie. The browser itself says whether this is its first visit today.
//
// Counting happens in memory and is added to the database every half minute, so a busy day costs few writes.
import { collection } from "./store/index.js";
import { REVENUE_STATUSES } from "./stats.js";
import { queue } from "./turn.js";
import { text } from "./validate.js";

const FLUSH_MS = 30_000;
const MAX_KEYS = 300; // different pages, sources or searches kept per day
const DAY = 86_400_000;
const NUMBERS = ["views", "visitors", "phone", "carts", "checkouts"];
const LISTS = ["pages", "sources", "searches", "cartItems"];

/** The day it is in India, as 2027-01-31. */
export const indianDay = (at = Date.now()) => new Date(new Date(at).getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);

// The same list as in the website's lib/track.ts. Anything else is not counted, so nobody can fill the report with made-up pages.
const PAGE = /^\/(shop(\/[\w-]{1,80})?|products\/[\w-]{1,120}|offers|blog(\/[\w-]{1,120})?|about|faq|contact|cart|checkout|login|account|policies\/[a-z]{1,20})?$/;
const BOT = /(?<!cu)bot|crawl|spider|slurp|preview|lighthouse|headless|facebookexternalhit|whatsapp\/|python|curl|axios|node|monitor/i;

const SOURCES = [
  [/gemini\.google/, "Gemini"],
  [/(^|\.)google\.|^google$|googlequicksearch/, "Google"],
  [/instagram|^ig$/, "Instagram"],
  [/facebook|^fb$|(^|\.)fb\.|^meta$/, "Facebook"],
  [/whatsapp|^wa\.me$/, "WhatsApp"],
  [/youtube|youtu\.be/, "YouTube"],
  [/chatgpt|openai/, "ChatGPT"],
  [/perplexity/, "Perplexity"],
  [/claude/, "Claude"],
  [/bing\.|^bing$|copilot/, "Bing"],
  [/duckduckgo/, "DuckDuckGo"],
  [/pinterest/, "Pinterest"],
  [/(^|\.)(x|t|twitter)\.(com|co)$|^twitter$/, "X"],
  [/shopify|(^|\.)shop\.app$/, "Back from the payment page"],
];
/** "l.instagram.com" or a campaign's utm_source, in words. */
export function sourceName(v) {
  const s = text(v, 80).toLowerCase().replace(/^www\./, "");
  if (!s) return "Direct";
  return SOURCES.find(([test]) => test.test(s))?.[1] ?? (/^[\w.-]{2,60}$/.test(s) ? s : "Other");
}

let waiting = new Map(); // day -> counts not saved yet
let timer = null;
const inOrder = queue();

function today() {
  const date = indianDay();
  if (!waiting.has(date)) waiting.set(date, { ...Object.fromEntries(NUMBERS.map((k) => [k, 0])), ...Object.fromEntries(LISTS.map((k) => [k, new Map()])) });
  return waiting.get(date);
}
const plus = (map, key, n = 1) => (map.has(key) || map.size < MAX_KEYS) && map.set(key, (map.get(key) ?? 0) + n);
const add = (into, from) => {
  for (const k of NUMBERS) into[k] += from[k] ?? 0;
  for (const k of LISTS) for (const [key, n] of from[k] ?? []) plus(into[k], key, n);
};

/** One thing that happened in a visitor's browser. */
export function countVisit(body, agent) {
  if (!agent || BOT.test(agent)) return;
  const event = text(body?.event, 20);
  if (event === "view") {
    const path = text(body.path, 200);
    if (!PAGE.test(path)) return;
    const d = today();
    d.views++;
    plus(d.pages, path);
    if (body.first === true) {
      d.visitors++;
      if (body.phone === true) d.phone++;
      plus(d.sources, sourceName(body.from));
    }
  } else if (event === "cart") {
    const slug = text(body.slug, 120);
    if (!/^[\w-]+$/.test(slug)) return;
    const d = today();
    d.carts++;
    plus(d.cartItems, slug);
  } else if (event === "checkout") today().checkouts++;
  else if (event === "search") {
    const q = text(body.q, 60).toLowerCase().replace(/\s+/g, " ");
    // somebody typing a phone number or an email into the search is nobody's business
    if (q.length < 2 || q.includes("@") || /\d{6}/.test(q.replace(/[\s-]/g, ""))) return;
    plus(today().searches, q);
  } else return;
  if (!timer) {
    timer = setTimeout(() => saveVisits(), FLUSH_MS);
    timer.unref();
  }
}

/** Adds what was counted since the last time to the database. */
export const saveVisits = () =>
  inOrder(async () => {
    clearTimeout(timer);
    timer = null;
    const batch = waiting;
    waiting = new Map();
    for (const [date, counts] of batch) {
      try {
        const saved = await collection("visits").findOne({ date });
        const sum = { ...Object.fromEntries(NUMBERS.map((k) => [k, saved?.[k] ?? 0])), ...Object.fromEntries(LISTS.map((k) => [k, new Map(saved?.[k] ?? [])])) };
        add(sum, counts);
        const doc = { ...sum, ...Object.fromEntries(LISTS.map((k) => [k, [...sum[k]]])) };
        if (saved) await collection("visits").updateOne({ _id: saved._id }, doc);
        else await collection("visits").insertOne({ date, ...doc });
      } catch (err) {
        console.error("[visits]", err.message);
        // kept for the next time
        if (waiting.has(date)) add(waiting.get(date), counts);
        else waiting.set(date, counts);
      }
    }
  });

// ---------- the report ----------

const PAGES = { "/": "Home page", "/shop": "Shop", "/offers": "Offers", "/blog": "Journal", "/about": "About us", "/faq": "Frequently asked questions", "/contact": "Contact us", "/cart": "Cart", "/checkout": "Checkout", "/login": "Sign in", "/account": "My account", "/policies/shipping": "Shipping & delivery", "/policies/returns": "Returns & exchanges", "/policies/privacy": "Privacy policy", "/policies/terms": "Terms of use" };
const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n);
const times = (n) => `${n.toLocaleString("en-IN")} ${n === 1 ? "time" : "times"}`;
const change = (now, before) => (before ? Math.round(((now - before) / before) * 100) : null);

export const PERIODS = [7, 30, 90];

/** Visits and orders of the last `days` days (today included), next to the same number of days before. */
export async function visitReport(days = 30) {
  await saveVisits();
  const length = PERIODS.includes(days) ? days : 30;
  const dayAt = (ago) => indianDay(Date.now() - ago * DAY);
  const [visits, oldest, orders, products, posts, categories] = await Promise.all([
    // the newest days first; a few more than needed, because two servers may each have written the same day
    collection("visits").find({}, { sort: { date: -1 }, limit: length * 2 + 30 }),
    collection("visits").find({}, { sort: { date: 1 }, limit: 1 }),
    collection("orders").find({}),
    collection("products").find({}),
    collection("posts").find({}),
    collection("categories").find({}),
  ]);
  const empty = () => ({ ...Object.fromEntries(NUMBERS.map((k) => [k, 0])), ...Object.fromEntries(LISTS.map((k) => [k, new Map()])) });
  const placed = orders.filter((o) => o.status !== "cancelled").map((o) => ({ date: indianDay(o.createdAt), paid: REVENUE_STATUSES.has(o.status) ? o.total : 0 }));

  function period(firstAgo, lastAgo) {
    const [from, to] = [dayAt(firstAgo), dayAt(lastAgo)];
    const sum = empty();
    for (const v of visits) if (v.date >= from && v.date <= to) add(sum, v);
    const own = placed.filter((o) => o.date >= from && o.date <= to);
    return { from, to, sum, orders: own.length, revenue: own.reduce((s, o) => s + o.paid, 0) };
  }
  const now = period(length - 1, 0);
  const before = period(length * 2 - 1, length);
  const since = oldest[0]?.date ?? null;
  const comparable = Boolean(since && since <= before.from); // only whole periods are worth comparing

  const numbers = (p) => ({ visitors: p.sum.visitors, views: p.sum.views, carts: p.sum.carts, checkouts: p.sum.checkouts, orders: p.orders, revenue: p.revenue });
  const daily = [...Array(length)].map((_, i) => {
    const date = dayAt(length - 1 - i);
    const own = visits.filter((v) => v.date === date);
    const sold = placed.filter((o) => o.date === date);
    return { date, visitors: own.reduce((s, v) => s + v.visitors, 0), views: own.reduce((s, v) => s + v.views, 0), orders: sold.length, revenue: sold.reduce((s, o) => s + o.paid, 0) };
  });

  const name = (path) => {
    const [, kind, slug] = path.split("/");
    if (kind === "products") return products.find((p) => p.slug === slug)?.name;
    if (kind === "blog" && slug) return posts.find((p) => p.slug === slug)?.title;
    if (kind === "shop" && slug) return categories.find((c) => c.slug === slug)?.name;
    return PAGES[path];
  };
  const pages = top(now.sum.pages, MAX_KEYS).map(([path, views]) => ({ path, name: name(path), views })).filter((p) => p.name);
  const report = {
    days: length,
    from: now.from,
    to: now.to,
    since,
    now: numbers(now),
    before: comparable ? numbers(before) : null,
    phoneShare: now.sum.visitors ? Math.round((now.sum.phone / now.sum.visitors) * 100) : null,
    daily,
    pages: pages.slice(0, 10),
    products: products
      .map((p) => ({ slug: p.slug, name: p.name, views: now.sum.pages.get(`/products/${p.slug}`) ?? 0, carts: now.sum.cartItems.get(p.slug) ?? 0 }))
      .filter((p) => p.views || p.carts)
      .sort((a, b) => b.views - a.views || b.carts - a.carts)
      .slice(0, 10),
    sources: top(now.sum.sources, 8).map(([source, visitors]) => ({ source, visitors })),
    searches: top(now.sum.searches, 10).map(([q, count]) => ({ q, count })),
  };
  return { ...report, words: inWords(report) };
}

/** The report in a few plain sentences. Only what the numbers say; with few visitors it says that too. */
function inWords(r) {
  const { now, before } = r;
  if (!now.visitors) return ["Nobody has been counted in this period yet. Counting starts with the first visit after this update is live."];
  const out = [];
  const diff = before && change(now.visitors, before.visitors);
  out.push(`The website had ${now.visitors.toLocaleString("en-IN")} ${now.visitors === 1 ? "visitor" : "visitors"} in the last ${r.days} days (counted per day)${diff === null ? "" : diff === 0 ? ", as many as in the period before" : `, ${Math.abs(diff)}% ${diff > 0 ? "more" : "fewer"} than in the ${r.days} days before`}. They opened ${now.views.toLocaleString("en-IN")} pages${r.phoneShare === null ? "" : `, and ${r.phoneShare}% came on a phone`}.`);
  if (r.sources[0]) out.push(`Most came from: ${r.sources.slice(0, 3).map((s) => `${s.source} (${s.visitors.toLocaleString("en-IN")})`).join(", ")}.`);
  out.push(`A product was added to a cart or bought directly ${times(now.carts)}, the payment page was opened ${times(now.checkouts)}, and ${now.orders} ${now.orders === 1 ? "order was" : "orders were"} placed.`);
  const unwanted = r.products.find((p) => p.views >= 20 && p.carts === 0);
  if (unwanted) out.push(`${unwanted.name} was opened ${times(unwanted.views)} but never added to a cart. Its price, photos or description may need a look.`);
  if (now.checkouts >= 10 && now.orders < now.checkouts / 2) out.push("More than half of the people who opened the payment page did not finish. Delivery costs and payment options are the first things to check.");
  if (now.visitors < 100) out.push("These are small numbers, so a few people can change every percentage a lot.");
  return out;
}
