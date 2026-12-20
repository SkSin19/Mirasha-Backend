import { Router } from "express";
import rateLimit from "express-rate-limit";
import { collection } from "../store/index.js";
import { audit } from "../audit.js";
import { adminPath, clearSession, hashPassword, isAdminEmail, publicUser, requireUser, setSession, verifyPassword } from "../auth.js";

const router = Router();

// Slow down password guessing: 10 attempts per 15 minutes per IP.
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: "Too many attempts - try again in a few minutes." } });

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sessionPayload(user) {
  const admin = isAdminEmail(user.email);
  // adminPath is only ever revealed to admins, so the panel's URL never ships in the public bundle
  return { user: publicUser(user), isAdmin: admin, ...(admin ? { adminPath: adminPath() } : {}) };
}

router.post("/auth/register", authLimiter, async (req, res) => {
  const name = String(req.body?.name ?? "").trim();
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const phone = String(req.body?.phone ?? "").trim();
  const password = String(req.body?.password ?? "");
  if (name.length < 2) return res.status(400).json({ error: "Please enter your name" });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Please enter a valid email" });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });

  const users = collection("users");
  // code lets the form switch to "Sign in" with the details already filled in
  if (await users.findOne({ email })) return res.status(409).json({ error: "You already have an account with this email - sign in instead.", code: "account_exists" });
  const user = await users.insertOne({ name, email, phone, passwordHash: await hashPassword(password), blocked: false, addresses: [] });
  setSession(res, user);
  res.status(201).json(sessionPayload(user));
});

router.post("/auth/login", authLimiter, async (req, res) => {
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const password = String(req.body?.password ?? "");
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Please enter a valid email" });
  const user = await collection("users").findOne({ email });
  // Unknown email: tell the form, so it can move the details to "Create account".
  // (This does reveal whether an email is registered; the rate limiter above slows probing.)
  if (!user) return res.status(401).json({ error: "No account found with this email - create one below.", code: "no_account" });
  if (!(await verifyPassword(password, user.passwordHash))) return res.status(401).json({ error: "Incorrect password. Please try again.", code: "wrong_password" });
  if (user.blocked) return res.status(403).json({ error: "This account has been disabled. Please contact support." });
  await collection("users").updateOne({ _id: user._id }, { lastLoginAt: new Date().toISOString() });
  setSession(res, user);
  if (isAdminEmail(user.email)) await audit({ ...req, user, ip: req.ip }, { action: "login", resource: "auth", target: { id: user._id, label: user.email }, summary: "signed in" });
  res.json(sessionPayload(user));
});

router.post("/auth/logout", (_req, res) => {
  clearSession(res);
  res.json({ ok: true });
});

router.get("/auth/me", (req, res) => {
  if (!req.user) return res.json({ user: null, isAdmin: false });
  res.json(sessionPayload(req.user));
});

router.put("/auth/me", requireUser, async (req, res) => {
  const set = {};
  if (typeof req.body?.name === "string" && req.body.name.trim().length >= 2) set.name = req.body.name.trim();
  if (typeof req.body?.phone === "string") set.phone = req.body.phone.trim();
  if (Array.isArray(req.body?.addresses)) set.addresses = req.body.addresses.slice(0, 5);
  if (req.body?.newPassword) {
    if (!(await verifyPassword(String(req.body.currentPassword ?? ""), req.user.passwordHash))) {
      return res.status(400).json({ error: "Current password is incorrect" });
    }
    if (String(req.body.newPassword).length < 8) return res.status(400).json({ error: "New password must be at least 8 characters" });
    set.passwordHash = await hashPassword(String(req.body.newPassword));
  }
  const user = await collection("users").updateOne({ _id: req.user._id }, set);
  res.json(sessionPayload(user));
});

router.get("/account/orders", requireUser, async (req, res) => {
  const orders = await collection("orders").find({ userId: req.user._id }, { sort: { createdAt: -1 } });
  res.json({ orders });
});

export default router;
