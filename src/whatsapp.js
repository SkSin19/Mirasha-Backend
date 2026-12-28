// The shop's WhatsApp, through Meta's official WhatsApp Cloud API. Messages arrive at
// /api/whatsapp/webhook; the answers are made in ./whatsapp-menu.js (menus) and ./ai/mira.js (typed
// questions). The team reads and answers chats in the admin panel, or in the WhatsApp Business app when
// the number is connected to both. Without the WHATSAPP_... settings nothing here is active.
import { createHmac, timingSafeEqual } from "node:crypto";
import { collection } from "./store/index.js";
import { answer } from "./ai/mira.js";
import { cleanPhone } from "./otp.js";
import * as say from "./whatsapp-menu.js";
import { clean, personName } from "./validate.js";

const env = (k) => (process.env[k] ?? "").trim();
const NEEDED = ["WHATSAPP_TOKEN", "WHATSAPP_PHONE_ID", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN"];
export const missingSettings = () => NEEDED.filter((k) => !env(k));
export const whatsappEnabled = () => !missingSettings().length;

const HOUR = 3600e3;
const KEEP = 80; // messages kept per chat
const PER_MINUTE = 15; // messages answered per person
const AI_PER_DAY = 40; // typed questions per person that go to the AI; menus always work
const HUMAN_FOR = 24 * HOUR; // the bot stays quiet this long after the team or "Talk to a person"

const chats = () => collection("whatsapp_chats");
const same = (a, b) => {
  const [x, y] = [a, b].map((v) => createHmac("sha256", "compare").update(String(v)).digest());
  return timingSafeEqual(x, y);
};
const failed = (status, message) => Object.assign(new Error(message), { status });

// ---------- sending ----------

async function call(body) {
  const res = await fetch(`${env("WHATSAPP_API_URL") || "https://graph.facebook.com/v27.0"}/${env("WHATSAPP_PHONE_ID")}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env("WHATSAPP_TOKEN")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", ...body }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw failed(502, `WhatsApp said: ${String(data.error?.error_data?.details ?? data.error?.message ?? res.status).slice(0, 200)}`);
  return data.messages?.[0]?.id ?? null;
}

const { short } = say;
/** One of our messages ({ text, image, list, buttons, link, footer }) the way WhatsApp wants it, within its limits. */
export function build(m) {
  const footer = m.footer ? { footer: { text: short(m.footer, 60) } } : {};
  const header = m.image ? { header: { type: "image", image: { link: m.image } } } : {};
  const cut = (n) => (m.text.length > n ? `${m.text.slice(0, n - 1).trimEnd()}…` : m.text);
  if (m.list) {
    const sections = m.list.sections.map((s) => ({ title: short(s.title, 24), rows: s.rows.map((r) => ({ id: r.id.slice(0, 200), title: short(r.title, 24), ...(r.description && { description: short(r.description, 72) }) })) }));
    return { type: "interactive", interactive: { type: "list", body: { text: cut(4096) }, ...footer, action: { button: short(m.list.button, 20), sections } } };
  }
  // the text of a message with buttons is limited; a longer one goes without them
  if (m.link && m.text.length <= 1024) return { type: "interactive", interactive: { type: "cta_url", ...header, body: { text: m.text }, ...footer, action: { name: "cta_url", parameters: { display_text: short(m.link.title, 20), url: m.link.url } } } };
  if (m.buttons?.length && m.text.length <= 1024) return { type: "interactive", interactive: { type: "button", ...header, body: { text: m.text }, ...footer, action: { buttons: m.buttons.slice(0, 3).map((b) => ({ type: "reply", reply: { id: b.id.slice(0, 256), title: short(b.title, 20) } })) } } };
  const tail = [m.link && `${m.link.title}: ${m.link.url}`, m.footer ?? (m.buttons && say.HINT)].filter(Boolean).join("\n\n");
  const room = 4096 - tail.length - 2;
  return { type: "text", text: { body: `${cut(room)}${tail ? `\n\n${tail}` : ""}`, preview_url: false } };
}

// ---------- chats ----------

/** Adds messages to a chat, newest last. Messages we already have (WhatsApp repeats them) are left out. */
async function record(phone, messages, set = {}) {
  const chat = await chats().findOne({ phone });
  const have = new Set((chat?.messages ?? []).map((m) => m.id).filter(Boolean));
  const fresh = messages.filter((m) => !m.id || !have.has(m.id));
  const all = [...(chat?.messages ?? []), ...fresh].slice(-KEEP);
  const doc = { messages: all, lastAt: all.at(-1)?.at ?? new Date().toISOString(), ...set };
  return chat ? chats().updateOne({ phone }, doc) : chats().insertOne({ phone, name: "", unread: 0, humanUntil: 0, ...doc });
}

async function send(phone, message) {
  const at = new Date().toISOString();
  let id;
  try {
    id = await call({ to: phone, recipient_type: "individual", ...build(message) });
  } catch (err) {
    if (!message.image) throw err;
    id = await call({ to: phone, recipient_type: "individual", ...build({ ...message, image: null }) }); // the photo may be the problem
  }
  await record(phone, [{ id, from: "bot", text: message.text, at, ...(message.list && { options: message.list.sections.flatMap((s) => s.rows.map((r) => r.title)) }) }]);
}

/** Who is writing: the account with this confirmed number, else somebody we know only by the number. Never an admin. */
async function personOf(phone, name) {
  const mobile = /^91\d{10}$/.test(phone) ? cleanPhone(phone) : "";
  const account = mobile && (await collection("users").findOne({ phone: mobile, phoneVerified: true }));
  if (account?.blocked) return null;
  const base = account || { _id: `whatsapp:${phone}`, name: name || "there", createdAt: null, addresses: [], wishlist: [] };
  return mobile ? { ...base, provenPhone: mobile } : base;
}

// ---------- answering ----------

const GREETING = /^(hi+|hey+|hello+|helo|hii+|namaste|namaskar|menu|main menu|start|help|options?|0|good (morning|afternoon|evening))( mira| mirasha| there)?[\s!.,]*$/i;
const PERSON = /\b(talk|speak|connect|chat)\b.{0,20}\b(to|with)\b.{0,20}\b(person|human|agent|someone|team|support|executive)\b|\b(customer care|real person|human agent)\b/i;
const QUIET = /^(stop|unsubscribe|band karo)[\s!.]*$/i;

const recent = new Map(); // phone -> times of the last minute
function tooFast(phone) {
  const now = Date.now();
  const times = [...(recent.get(phone) ?? []).filter((t) => now - t < 60e3), now];
  recent.set(phone, times);
  if (recent.size > 5000) for (const [k, v] of recent) if (now - v.at(-1) > 60e3) recent.delete(k);
  return times.length > PER_MINUTE;
}

async function choose(id, user) {
  const [kind, ...rest] = id.split(":");
  const last = Number(rest.at(-1));
  const start = rest.length && Number.isInteger(last) && last >= 0 ? last : 0;
  switch (kind) {
    case "shop": return say.categories(start);
    case "all": return say.categories(start);
    case "c": return say.category(rest[0], rest.length > 1 ? start : 0);
    case "needs": return say.needs();
    case "n": return say.need(Number(rest[0]), rest.length > 1 ? start : 0);
    case "best": return say.best(start);
    case "p": return say.product(rest[0]);
    case "u": return say.howToUse(rest[0]);
    case "offers": return say.offers();
    case "orders": return say.orders(user, start);
    case "o": return say.order(user, rest[0]);
    case "help": return say.help();
    case "h": return say.topic(rest[0]);
    case "ask": return say.askAway();
    default: return say.menu(user?.name && user.name !== "there" ? user.name.split(" ")[0] : "");
  }
}

/** The chat so far in the form the AI wants: turns that alternate, starting with the customer. */
function historyOf(messages) {
  const out = [];
  for (const m of messages.slice(-12)) {
    const role = m.from === "customer" ? "user" : "assistant";
    if (!m.text) continue;
    if (out.at(-1)?.role === role) out.at(-1).content += `\n${m.text}`;
    else out.push({ role, content: m.text });
    out.at(-1).content = out.at(-1).content.slice(0, 4000);
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

async function handle(m, name, greeting) {
  const phone = m.from;
  const pressed = m.interactive?.list_reply ?? m.interactive?.button_reply;
  const text = clean(pressed?.title ?? m.text?.body ?? m.button?.text ?? "").trim().slice(0, 2000);
  if (["reaction", "system", "ephemeral", "unsupported"].includes(m.type)) return;
  const before = await chats().findOne({ phone });
  if (before?.messages?.some((x) => x.id === m.id)) return; // WhatsApp sends a message again when it isn't sure we got it

  const sentAt = Number(m.timestamp) * 1000 || Date.now();
  const at = new Date(sentAt).toISOString();
  const wake = pressed ? pressed.id !== "person" : GREETING.test(text) || (greeting && text === greeting);
  const waiting = (before?.humanUntil ?? 0) > Date.now();
  const human = waiting && !wake;
  const chat = await record(phone, [{ id: m.id, from: "customer", text: text || `(${m.type})`, at }], { name: name || before?.name || "", lastInAt: at, ...(human && { unread: (before.unread ?? 0) + 1 }), ...(waiting && wake && { humanUntil: 0 }) });
  if (human) return; // the team is answering
  if (Date.now() - sentAt > 6 * HOUR) return; // the server was away too long: an answer now would only confuse
  if (tooFast(phone)) return;
  call({ status: "read", message_id: m.id, typing_indicator: { type: "text" } }).catch(() => {});

  const user = await personOf(phone, name);
  if (pressed?.id === "person" || (!pressed && PERSON.test(text))) {
    await chats().updateOne({ phone }, { humanUntil: Date.now() + HUMAN_FOR, unread: (chat.unread ?? 0) + 1 });
    return send(phone, await say.person());
  }
  if (!pressed && QUIET.test(text)) {
    await chats().updateOne({ phone }, { humanUntil: Date.now() + 365 * 24 * HOUR });
    return send(phone, { text: "Okay, I won't answer here any more. Send *menu* if you need me again." });
  }
  if (wake) return send(phone, await choose(pressed?.id ?? "menu", user));
  if (!text) return send(phone, { text: "I can only read text messages. Please type your question, or let our team have a look.", buttons: [{ id: "person", title: "Talk to a person" }, { id: "menu", title: "Main menu" }] });
  if (text.length > 1000) return send(phone, { text: "That message is a little long for me. Could you ask it in a few sentences?", buttons: [{ id: "person", title: "Talk to a person" }, { id: "menu", title: "Main menu" }] });

  const today = new Date().toISOString().slice(0, 10);
  const asked = before?.asked?.day === today ? before.asked.count : 0;
  if (asked >= AI_PER_DAY) return send(phone, { text: "You've asked a lot today, thank you! The menu still works, and our team can help with anything else.", buttons: [{ id: "person", title: "Talk to a person" }, { id: "menu", title: "Main menu" }] });
  await chats().updateOne({ phone }, { asked: { day: today, count: asked + 1 } });
  const made = await answer({ history: historyOf(chat.messages), user, role: user ? "customer" : "guest", channel: "whatsapp" });
  await send(phone, say.reply(made));
}

const lines = new Map(); // phone -> the work still to do, so two quick messages are answered one after the other
function inTurn(phone, work) {
  const next = (lines.get(phone) ?? Promise.resolve()).then(work).catch((err) => console.error("[whatsapp]", err.message));
  lines.set(phone, next);
  void next.then(() => lines.get(phone) === next && lines.delete(phone));
  return next;
}

// ---------- webhook ----------

/** Meta asks once, when the address is entered there, whether it is really ours. */
export function verifyWebhook(req, res) {
  const token = req.query["hub.verify_token"];
  if (!whatsappEnabled() || req.query["hub.mode"] !== "subscribe" || typeof token !== "string" || !same(token, env("WHATSAPP_VERIFY_TOKEN"))) return res.status(403).end();
  res.type("text/plain").send(String(req.query["hub.challenge"] ?? "").replace(/[^\w.-]/g, ""));
}

export async function whatsappWebhook(req, res) {
  if (!whatsappEnabled()) return res.status(404).json({ error: "Not found" });
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const expected = `sha256=${createHmac("sha256", env("WHATSAPP_APP_SECRET")).update(raw).digest("hex")}`;
  if (!same(req.headers["x-hub-signature-256"] ?? "", expected)) return res.status(401).json({ error: "Bad signature" });
  let body;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    return res.status(400).json({ error: "Bad request" });
  }
  res.sendStatus(200); // answer at once; the work goes on
  const settings = await collection("settings").findOne({ key: "site" }).catch(() => null);
  const greeting = String(settings?.whatsappMessage ?? "").trim();
  for (const { field, value } of (Array.isArray(body?.entry) ? body.entry : []).flatMap((e) => e?.changes ?? []).filter(Boolean)) {
    if (value?.metadata?.phone_number_id !== env("WHATSAPP_PHONE_ID")) continue; // another number of the same business
    if (field === "messages") {
      for (const m of value.messages ?? []) {
        if (!/^\d{6,20}$/.test(m?.from ?? "") || typeof m.id !== "string") continue;
        const name = personName(value.contacts?.find((c) => c.wa_id === m.from)?.profile?.name);
        void inTurn(m.from, () => handle(m, name, greeting));
      }
      for (const s of value.statuses ?? []) if (s?.status === "failed") console.error("[whatsapp] not delivered:", s.errors?.[0]?.title ?? "unknown reason");
    }
    // the team answered in the WhatsApp Business app: keep it in the chat, and let them talk
    if (field === "smb_message_echoes")
      for (const m of value.message_echoes ?? []) {
        if (!/^\d{6,20}$/.test(m?.to ?? "") || typeof m.id !== "string") continue;
        void inTurn(m.to, () => record(m.to, [{ id: m.id, from: "team", text: m.text?.body?.slice(0, 2000) ?? `(${m.type})`, at: new Date(Number(m.timestamp) * 1000 || Date.now()).toISOString() }], { humanUntil: Date.now() + HUMAN_FOR, unread: 0 }));
      }
  }
}

// ---------- admin panel ----------

const canReply = (chat) => Date.now() - Date.parse(chat.lastInAt ?? 0) < 24 * HOUR; // WhatsApp's own rule
const summary = ({ phone, name, lastAt, unread, humanUntil, messages }) => ({ phone, name, lastAt, unread: unread ?? 0, human: humanUntil > Date.now(), last: messages.at(-1)?.text?.slice(0, 120) ?? "", from: messages.at(-1)?.from ?? "" });

export async function listChats() {
  const all = await chats().find({}, { sort: { lastAt: -1 } });
  return { enabled: whatsappEnabled(), missing: missingSettings(), unread: all.reduce((n, c) => n + (c.unread ?? 0), 0), chats: all.slice(0, 300).map(summary) };
}

async function find(phone) {
  const chat = await chats().findOne({ phone: String(phone) });
  if (!chat) throw failed(404, "Not found");
  return chat;
}
const full = (chat) => ({ ...summary(chat), canReply: canReply(chat), messages: chat.messages });

export async function openChat(phone) {
  const chat = await find(phone);
  return full(chat.unread ? await chats().updateOne({ phone: chat.phone }, { unread: 0 }) : chat);
}

/** An answer typed by the team. The bot then stays quiet in this chat for a day. */
export async function replyAs(admin, phone, typed) {
  const text = typeof typed === "string" ? typed.trim() : "";
  if (!text) throw failed(400, "Write a message first");
  if (text.length > 4000) throw failed(400, "This message is too long for WhatsApp");
  if (!whatsappEnabled()) throw failed(400, "WhatsApp isn't connected yet");
  const chat = await find(phone);
  if (!canReply(chat)) throw failed(400, "WhatsApp only allows an answer within 24 hours of the customer's last message");
  let made;
  await new Promise((done, stop) => {
    void inTurn(chat.phone, async () => {
      try {
        const id = await call({ to: chat.phone, recipient_type: "individual", type: "text", text: { body: text, preview_url: true } });
        made = await record(chat.phone, [{ id, from: "team", by: admin.email, text, at: new Date().toISOString() }], { humanUntil: Date.now() + HUMAN_FOR, unread: 0 });
        done();
      } catch (err) {
        stop(err);
      }
    });
  });
  return full(made);
}

/** Hands a chat to the team (true) or back to the bot (false). */
export async function setHuman(phone, human) {
  const chat = await find(phone);
  return full(await chats().updateOne({ phone: chat.phone }, { humanUntil: human ? Date.now() + HUMAN_FOR : 0 }));
}
