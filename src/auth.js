import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import jwt from "jsonwebtoken";
import { collection } from "./store/index.js";

const scrypt = promisify(scryptCb);

export const SESSION_COOKIE = "mirasha_session";
const SESSION_DAYS = 7;

export function secret() {
  const s = process.env.JWT_SECRET;
  if (s && s.length >= 32) return s;
  if (process.env.NODE_ENV === "production") throw new Error("JWT_SECRET must be set (32+ characters) in production");
  return "dev-only-insecure-secret-change-me-0123456789";
}

// ---------- passwords (scrypt, per-user salt) ----------

export async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const key = await scrypt(password, salt, 64);
  return `scrypt:${salt}:${key.toString("hex")}`;
}

export async function verifyPassword(password, stored) {
  const [, salt, hex] = String(stored).split(":");
  if (!salt || !hex) return false;
  const key = await scrypt(password, salt, 64);
  const expected = Buffer.from(hex, "hex");
  return expected.length === key.length && timingSafeEqual(expected, key);
}

// ---------- admin gating ----------

/**
 * ADMIN_ACCOUNTS = "email:initialPassword,email:initialPassword" - accounts created on start-up
 * if they don't exist yet (an existing account's password is never overwritten, so admins
 * can change theirs from /account).
 */
export function adminAccounts() {
  return (process.env.ADMIN_ACCOUNTS || "")
    .split(",")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf(":");
      return { email: (i === -1 ? pair : pair.slice(0, i)).trim().toLowerCase(), password: i === -1 ? "" : pair.slice(i + 1) };
    })
    .filter((a) => a.email);
}

/** Admin access is gated by email: addresses in ADMIN_EMAILS or ADMIN_ACCOUNTS get the panel. */
export function isAdminEmail(email) {
  const list = (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .concat(adminAccounts().map((a) => a.email));
  return list.includes(String(email).toLowerCase());
}

/** Creates the ADMIN_ACCOUNTS users that don't exist yet. */
export async function ensureAdminAccounts() {
  const users = collection("users");
  for (const { email, password } of adminAccounts()) {
    if (await users.findOne({ email })) continue;
    if (password.length < 8) {
      console.warn(`[admin] ${email}: no account and no initial password (8+ chars) in ADMIN_ACCOUNTS - skipped`);
      continue;
    }
    const name = email.split("@")[0].replace(/[._-]admin$/, "").replace(/[._-]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    await users.insertOne({ name, email, phone: "", passwordHash: await hashPassword(password), blocked: false, addresses: [], role: "admin" });
    console.log(`[admin] created admin account ${email}`);
  }
}

/** The secret admin URL segment, only ever sent to signed-in admins. */
export const adminPath = () => process.env.ADMIN_PATH || null;

// ---------- sessions ----------

export function setSession(res, user) {
  const token = jwt.sign({ sub: user._id, v: user.sessionVersion ?? 0 }, secret(), { expiresIn: `${SESSION_DAYS}d` });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
    path: "/",
  });
}

export function clearSession(res) {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}

export function publicUser(u) {
  if (!u) return null;
  const { passwordHash, ...rest } = u;
  return rest;
}

/** Attaches req.user (or null) from the session cookie. Never throws. */
export async function attachUser(req, _res, next) {
  req.user = null;
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) {
    try {
      const { sub, v = 0 } = jwt.verify(token, secret());
      const user = sub ? await collection("users").findOne({ _id: sub }) : null;
      // v changes with the password, which signs out every other device
      if (user && !user.blocked && v === (user.sessionVersion ?? 0)) req.user = user;
    } catch {
      // expired or tampered token - treat as signed out
    }
  }
  next();
}

export function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ error: "Please sign in" });
  next();
}

/** Non-admins get a 404 so the admin API's existence isn't revealed. */
export function requireAdmin(req, res, next) {
  if (!req.user || !isAdminEmail(req.user.email)) return res.status(404).json({ error: "Not found" });
  next();
}
