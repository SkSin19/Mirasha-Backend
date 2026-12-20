import { Router } from "express";
import rateLimit from "express-rate-limit";
import Anthropic from "@anthropic-ai/sdk";
import { collection } from "../store/index.js";
import { retrieve } from "../ai/retriever.js";

/*
 * AI shopping assistant - retrieval-augmented answers, streamed over Server-Sent Events.
 *
 * Model: Claude Haiku 5.5 by default ($0.10 in / $0.50 out per million tokens), chosen for the
 * ₹300–400/month budget. Override with CHAT_MODEL. Needs ANTHROPIC_API_KEY; without it the
 * endpoint still answers with the retrieved snippets so the widget keeps working.
 *
 * Cost control: the static system prompt (rules + catalogue) is cached, retrieved context
 * goes in the latest user turn only, history is capped, effort is "low", and the endpoint
 * is rate-limited per IP.
 */

const router = Router();
const MODEL = process.env.CHAT_MODEL || "claude-haiku-5-5";
const MAX_HISTORY = 8; // previous turns sent back to the model
const MAX_INPUT_CHARS = 1000;

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;

const chatLimiter = rateLimit({ windowMs: 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false, message: { error: "You're sending messages quickly - please wait a moment." } });

/** "For more details, message … on WhatsApp at [+91 …](https://wa.me/…)" - from the site settings. */
async function whatsappLine() {
  const s = (await collection("settings").findOne({ key: "site" })) ?? {};
  const digits = String(s.whatsappNumber ?? "").replace(/\D/g, "");
  if (!digits) return s.supportEmail ? `For more details, email the Mirasha team at ${s.supportEmail}.` : "For more details, please contact the Mirasha team.";
  const shown = s.supportPhone || `+${digits}`;
  const url = `https://wa.me/${digits}${s.whatsappMessage ? `?text=${encodeURIComponent(s.whatsappMessage)}` : ""}`;
  return `For more details, message the Mirasha team on WhatsApp at [${shown}](${url}) - they'll be happy to help.`;
}

async function systemPrompt() {
  const [products, contactLine] = await Promise.all([collection("products").find({}), whatsappLine()]);
  const catalogue = products
    .filter((p) => p.isActive !== false)
    .sort((a, b) => a.slug.localeCompare(b.slug)) // stable order keeps the prompt cacheable
    .map((p) => `- ${p.name}${p.isCombo ? " [combo]" : ""} - ${p.tagline} - ₹${p.variants[0].price} (${p.variants[0].label}) - /products/${p.slug}`)
    .join("\n");
  return `You are Mira, the friendly shopping assistant for Mirasha - "The Art of Inner Harmony" - a premium Ayurvedic and modern wellness brand from India (website www.mirasha.in).

How to answer:
- Help customers choose Mirasha products, understand ingredients, benefits and usage, and with orders, shipping and offers.
- Use the provided <context> and the catalogue below as your source of truth. Never guess or make up facts (prices, availability, delivery dates, order status, policies, ingredients).
- Whenever you don't have the information to answer (it isn't in the context or catalogue, or it's about a specific order, payment, delivery or anything only the team can check), say so briefly and end your reply with this exact line, link included:
${contactLine}
- Never use em dashes; use a normal hyphen (-) or a comma instead.
- Keep replies short and warm: 2–5 sentences, or a few bullet points. Prices are in Indian rupees (₹).
- When you recommend a product, mention its name and link it as a relative path, e.g. [Shilajit Resin](/products/shilajit-resin).
- You are not a doctor. Never diagnose or promise to treat or cure a condition. For medical conditions, pregnancy, children or medication, advise consulting a doctor before use, and mention relevant precautions.
- Only discuss Mirasha, wellness and Ayurveda topics; politely steer other requests back.

Catalogue:
${catalogue}`;
}

function sse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

router.post("/chat", chatLimiter, async (req, res) => {
  const incoming = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const history = incoming
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-(MAX_HISTORY * 2 + 1))
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (history.length && history[0].role !== "user") history.shift();
  const question = history.at(-1);
  if (!question || question.role !== "user") return res.status(400).json({ error: "Ask a question to get started" });
  if (question.content.length > MAX_INPUT_CHARS) return res.status(400).json({ error: "That message is a little long - please shorten it." });

  const hits = await retrieve(question.content, 6);
  const sources = [...new Map(hits.filter((h) => h.source.url).map((h) => [h.source.url, h.source])).values()].slice(0, 4);

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  // No API key yet: answer from retrieval alone so the assistant is still useful.
  if (!client) {
    const contact = await whatsappLine();
    const text = hits.length
      ? `Here's what I found:\n\n${sources.map((s) => `- [${s.title}](${s.url})`).join("\n") || hits[0].text.slice(0, 280)}\n\n${contact}`
      : `I don't have information about that yet. ${contact}`;
    sse(res, { text });
    sse(res, { done: true, sources });
    return res.end();
  }

  const context = hits.map((h, i) => `[${i + 1}] (${h.source.title}) ${h.text}`).join("\n\n") || "No matching documents.";
  const messages = [
    ...history.slice(0, -1),
    { role: "user", content: `<context>\n${context}\n</context>\n\nCustomer question: ${question.content}` },
  ];

  let aborted = false;
  req.on("close", () => (aborted = true));
  try {
    const stream = client.messages.stream({
      model: MODEL,
      max_tokens: 2048,
      output_config: { effort: "low" }, // chat doesn't need deep reasoning; keeps cost down
      system: [{ type: "text", text: await systemPrompt(), cache_control: { type: "ephemeral" } }],
      messages,
    });
    for await (const event of stream) {
      if (aborted) {
        stream.abort();
        break;
      }
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") sse(res, { text: event.delta.text.replaceAll("\u2014", "-") }); // house style: no em dashes
    }
    if (!aborted) {
      const final = await stream.finalMessage();
      if (final.stop_reason === "refusal") {
        sse(res, { text: "Sorry, I can't help with that one. For anything about Mirasha products, I'm happy to help!" });
      }
      await collection("chat_logs").insertOne({
        question: question.content.slice(0, 500),
        model: MODEL,
        stopReason: final.stop_reason,
        usage: final.usage,
        sources: sources.map((s) => s.url),
      });
      sse(res, { done: true, sources });
    }
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) sse(res, { error: "The assistant is busy right now - please try again in a minute." });
    else if (err instanceof Anthropic.AuthenticationError) sse(res, { error: "The assistant isn't configured correctly yet." });
    else if (err instanceof Anthropic.APIError) sse(res, { error: "The assistant is unavailable right now. Please try again shortly." });
    else sse(res, { error: "Something went wrong. Please try again." });
    console.error("[chat]", err.status ?? "", err.message);
  }
  res.end();
});

export default router;
