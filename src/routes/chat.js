import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { isAdminEmail } from "../auth.js";
import { answer } from "../ai/mira.js";

// Mira on the website: answers streamed over Server-Sent Events. How she answers is in ../ai/mira.js.

const router = Router();
const MAX_HISTORY = 8; // previous turns sent back to the model
const MAX_INPUT_CHARS = 1000;

const chatLimiter = rateLimit({ windowMs: 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false, message: { error: "You're sending messages quickly - please wait a moment." } });

// one person's AI answers per day; the simple answers go on after that (several people can share an address)
const dailyLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  limit: 200,
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: (req) => (req.user ? `user:${req.user._id}` : ipKeyGenerator(req.ip ?? "")),
  handler: (req, _res, next) => {
    req.simpleAnswers = true;
    next();
  },
});

router.post("/chat", chatLimiter, dailyLimiter, async (req, res) => {
  const incoming = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const history = incoming
    .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-(MAX_HISTORY * 2 + 1))
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (history.length && history[0].role !== "user") history.shift();
  const question = history.at(-1);
  if (!question || question.role !== "user") return res.status(400).json({ error: "Ask a question to get started" });
  if (question.content.length > MAX_INPUT_CHARS) return res.status(400).json({ error: "That message is a little long - please shorten it." });

  // who is asking comes from the session cookie, never from the message
  const role = !req.user ? "guest" : isAdminEmail(req.user.email) ? "admin" : "customer";

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
  const gone = new AbortController();
  res.on("close", () => gone.abort());

  let wrote = false;
  try {
    const reply = await answer({
      history,
      user: req.user,
      role,
      simple: Boolean(req.simpleAnswers),
      signal: gone.signal,
      onText: (text) => {
        wrote = true;
        send({ text });
      },
    });
    if (reply) send({ done: true, buttons: reply.buttons });
  } catch (err) {
    if (gone.signal.aborted) return;
    if (!wrote) console.error("[chat]", err.message);
    send({ error: wrote ? "The connection to the assistant was interrupted. Please ask again." : "Something went wrong. Please try again." });
  } finally {
    res.end();
  }
});

export default router;
