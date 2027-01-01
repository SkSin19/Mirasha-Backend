// Answers without an AI model: used while there is no ANTHROPIC_API_KEY, or when the model can't be
// reached. It knows the same facts, with the same limits per role, in simpler words.
import { collection } from "../store/index.js";
import { shopStats } from "../stats.js";
import { visitReport } from "../visits.js";
import { retrieve } from "./retriever.js";
import { isOrder, ordersOf } from "../orders.js";
import { buttons, ownOrder } from "./pages.js";
import { day, orderFacts } from "./tools.js";

const rupees = (n) => `₹${Number(n ?? 0).toLocaleString("en-IN")}`;
const PAGES = [
  [/\bcart\b/, "cart"], [/\bcheck ?out\b/, "checkout"], [/\boffers?\b|\bdeals?\b/, "offers"], [/\bcoupons?\b/, "coupons"], [/\baddress(es)?\b/, "addresses"],
  [/\bwish ?list\b|\bsaved\b/, "saved"], [/\bmy reviews?\b/, "my_reviews"], [/\b(password|security)\b/, "security"], [/\b(profile|personal details)\b/, "details"], [/\baccount\b/, "account"],
  [/\borders?\b/, "orders"], [/\b(sign|log) ?in\b/, "sign_in"], [/\b(journal|blog|articles?)\b/, "journal"], [/\bprivacy\b/, "policy_privacy"], [/\bterms\b/, "policy_terms"],
  [/\breturns?\b|\brefunds?\b|\bexchange\b|\bcancel/, "policy_returns"], [/\b(shipping|delivery)\b/, "policy_shipping"], [/\bwhats ?app\b/, "whatsapp"], [/\bcontact\b/, "contact"], [/\babout (us|mirasha)\b/, "about"], [/\bfaqs?\b/, "faq"], [/\bshop\b|\ball products\b/, "shop"], [/\bhome ?page\b/, "home"],
];

export function orderText(f) {
  const lines = [`Order **${f.order_number}**, placed on ${f.placed_on}: **${f.status}**.`, ...f.items.map((i) => `- ${i.name}${i.size ? ` (${i.size})` : ""} x ${i.quantity}`), `Total: ${rupees(f.total)}`];
  for (const p of f.parcels) if (p.tracking_number || p.state) lines.push(`Parcel: ${[p.state, p.courier, p.tracking_number && `tracking number ${p.tracking_number}`].filter(Boolean).join(", ")}`);
  for (const r of f.requests) lines.push(`Your ${r.type} request from ${r.sent_on}: ${r.state}.${r.reply ? ` Reply: ${r.reply}` : ""}`);
  return lines.join("\n");
}

export async function basicAnswer(question, ctx) {
  const q = question.toLowerCase();
  const number = /\b(mw?t?\s?-?\d{4,8})\b/i.exec(question)?.[1] ?? /\border\s*(?:no\.?|number|#)?\s*#?(\d{1,8})\b/i.exec(question)?.[1];
  const howTo = /\b(how (do|can|to|does)|policy|can i|is it possible)\b/.test(q);
  const answer = async (text, pages) => ({ text, buttons: await buttons(pages, ctx) });

  if (ctx.role === "admin" && /\b(visitors?|traffic|analytics|website report|visits)\b/.test(q)) {
    return answer((await visitReport(30)).words.join("\n"), [{ page: "admin_report" }]);
  }
  if (ctx.role === "admin" && /\b(sales|revenue|low (on|in) stock|low stock|running low|out of stock|dashboard|summary|open requests?|best sell)/.test(q)) {
    const s = await shopStats();
    return answer([`Revenue: ${rupees(s.revenue)} from ${s.orders} orders (average ${rupees(s.averageOrder)}).`, `Orders to handle: ${s.pendingOrders}. Customer requests waiting: ${s.openRequests}.`, s.lowStock.length ? `Low stock:\n${s.lowStock.slice(0, 8).map((v) => `- ${v.name} (${v.label}): ${v.stock} left`).join("\n")}` : "Nothing is low on stock."].join("\n"), [{ page: "admin_dashboard" }, { page: "admin_orders" }, { page: "admin_products" }]);
  }

  if (number || (!howTo && /\b(where|track|status|my|last|latest|recent)\b.*\b(orders?|parcel|package|delivery|refund)\b|\btrack\b|\border status\b/.test(q))) {
    if (ctx.role === "guest") return answer("Please sign in and I can look up your orders for you.", [{ page: "orders" }, { page: "whatsapp" }]);
    if (number) {
      const o = await ownOrder(ctx.user, number);
      if (!o && ctx.role === "admin") {
        const theirs = (await collection("orders").find({})).find((x) => isOrder(x, number));
        if (theirs) return answer(`${theirs.customer?.name ?? "A customer"}'s order. ${orderText(await orderFacts(theirs)).replace(/^Your (.+?) request/gm, "Their $1 request")}`, [{ page: "admin_orders" }]);
      }
      if (!o) return answer("I can't find an order with this number on your account. Please check the number, or look through your orders.", [{ page: "orders" }, { page: "whatsapp" }]);
      return answer(orderText(await orderFacts(o)), [{ page: "order", id: o.orderNumber }, ...(o.shipments?.length ? [{ page: "track_parcel", id: o.orderNumber }] : [])]);
    }
    const mine = await ordersOf(ctx.user);
    if (!mine.length) return answer("You don't have any orders on this account yet.", [{ page: "shop" }, { page: "offers" }]);
    const [last, ...rest] = mine;
    const more = rest.slice(0, 4).map((o) => `- ${o.orderNumber}, ${day(o.createdAt)}, ${rupees(o.total)}`).join("\n");
    return answer(`${orderText(await orderFacts(last))}${more ? `\nEarlier orders:\n${more}` : ""}`, [{ page: "order", id: last.orderNumber }, ...(last.shipments?.length ? [{ page: "track_parcel", id: last.orderNumber }] : []), { page: "orders" }]);
  }

  const asked = PAGES.filter(([re]) => re.test(q)).map(([, page]) => ({ page }));
  if (asked.length && /\b(open|go to|take me|show me|link|where is|where's|page)\b/.test(q)) return answer("Here you go:", asked.slice(0, 3));

  const hits = await retrieve(question, 5);
  const top = hits[0];
  if (top?.source.type === "guide" || top?.source.type === "info") return answer(top.text.slice(top.source.title.length + 2, 900), (top.source.pages ?? ["contact", "whatsapp"]).map((page) => ({ page })));
  const items = hits.filter((h) => h.source.slug);
  if (items.length) return answer("This is what I found for you:", items.slice(0, 4).map((h) => ({ page: h.source.type === "article" ? "article" : "product", id: h.source.slug })));
  return answer("I don't have an answer to that. The Mirasha team will be happy to help.", [{ page: "whatsapp" }, { page: "contact" }]);
}
