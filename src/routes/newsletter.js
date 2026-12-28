import { Router } from "express";
import rateLimit from "express-rate-limit";
import { collection } from "../store/index.js";
import { email as cleanEmail, text } from "../validate.js";

/*
 * "Get the latest offers" sign-ups from the home page. Each email is stored once in the
 * `subscribers` collection; admins see and export the list in the admin panel (Subscribers tab).
 * Nothing is emailed yet - this only collects the list.
 */

const router = Router();

// A handful of sign-ups per IP is plenty; this stops bots filling the list.
const subscribeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false, message: { error: "Too many attempts - try again in a few minutes." } });

router.post("/newsletter", subscribeLimiter, async (req, res) => {
  const email = cleanEmail(req.body?.email);
  if (!email) return res.status(400).json({ error: "Please enter a valid email address." });

  const subscribers = collection("subscribers");
  const existing = await subscribers.findOne({ email });
  const now = new Date().toISOString();
  if (!existing) {
    await subscribers.insertOne({
      email,
      status: "subscribed",
      source: text(req.body?.source, 40).replace(/[^\w -]/g, "") || "home",
      userId: req.user?._id ?? null, // set when a signed-in customer subscribes
      subscribedAt: now,
    });
  } else if (existing.status !== "subscribed") {
    await subscribers.updateOne({ _id: existing._id }, { status: "subscribed", subscribedAt: now });
  }
  // Same answer whether or not the email was already on the list, so the form can't be used
  // to check who has signed up.
  res.json({ ok: true });
});

export default router;
