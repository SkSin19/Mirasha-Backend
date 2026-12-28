// How often one visitor may ask. The general limit covers every address of the API; the stricter ones stand next
// to the routes they protect. A visitor is an address (./client-ip.js finds the right one) or a signed-in account.
import { createHmac, timingSafeEqual } from "node:crypto";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

const reading = (req) => req.method === "GET" || req.method === "HEAD";
const address = (req) => ipKeyGenerator(req.ip ?? "");
export const visitor = (req) => (req.user ? `user:${req.user._id}` : address(req));

/** At most `limit` requests in so many minutes for one visitor. */
export const perVisitor = (limit, minutes, options = {}) =>
  rateLimit({ windowMs: minutes * 60 * 1000, limit, standardHeaders: true, legacyHeaders: false, keyGenerator: visitor, message: { error: "Too many requests - please try again in a few minutes." }, ...options });

/** The website's own server, building its pages: many requests from one address are normal. */
function website(req) {
  const secret = (process.env.ADMIN_PATH ?? "").trim();
  const given = Buffer.from(String(req.headers["x-mirasha-site"] ?? ""), "hex");
  if (!secret || given.length !== 32) return false;
  return timingSafeEqual(given, createHmac("sha256", secret).update("website").digest());
}

/** For everything: 600 reads and 120 changes a minute. Photos and videos are not counted, one page loads many. */
export const generalLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: (req) => (reading(req) ? 600 : 120),
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: (req) => `${reading(req) ? "read" : "write"}:${address(req)}`,
  skip: (req) => (reading(req) && /^\/api\/(health|uploads\/)/.test(req.originalUrl)) || website(req),
  message: { error: "Too many requests - please wait a minute and try again." },
});

/** Webhooks: only refused ones count, so Shopify and WhatsApp are never slowed down. */
export const webhookLimit = rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: false, legacyHeaders: false, skipSuccessfulRequests: true, keyGenerator: address, message: { error: "Too many requests" } });
