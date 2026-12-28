// Who is really asking. Between a visitor and this server stand the website's host and the API's host, so
// the address of the connection is always one of theirs. The limits on sign-ins and messages count per
// address: with the wrong one, all visitors share a limit and one attacker can use it up for everybody.
import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

const FRESH = 5 * 60 * 1000;

/** What the website says about its visitor (proxy.ts there), signed with ADMIN_PATH, which both sides have. */
function fromWebsite(req) {
  const secret = (process.env.ADMIN_PATH ?? "").trim();
  const [ip, at, given] = String(req.headers["x-mirasha-client"] ?? "").split(" ");
  if (!secret || !given || !isIP(ip) || !(Math.abs(Date.now() - Number(at)) < FRESH)) return null;
  const expected = createHmac("sha256", secret).update(`client:${ip}:${at}`).digest();
  const sent = Buffer.from(given, "hex");
  return sent.length === expected.length && timingSafeEqual(sent, expected) ? ip : null;
}

/** Someone who calls the API directly: on Render, Cloudflare stands in front and writes this header itself. */
function fromHost(req) {
  const ip = process.env.RENDER ? String(req.headers["cf-connecting-ip"] ?? "") : "";
  return isIP(ip) ? ip : null;
}

/** Puts the visitor's address in req.ip, for the limits and the activity log. */
export function clientIp(req, _res, next) {
  const ip = fromWebsite(req) ?? fromHost(req);
  if (ip) Object.defineProperty(req, "ip", { value: ip, configurable: true });
  next();
}
