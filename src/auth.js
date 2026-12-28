import { createHmac, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import jwt from "jsonwebtoken";
import { collection } from "./store/index.js";
import { isLive } from "./config/db.js";

const scrypt = promisify(scryptCb);

export const SESSION_COOKIE = "mirasha_session";
const SESSION_DAYS = 7;
const DEVICE_COOKIE = "mirasha_device";
const DEVICE_DAYS = 180;

export function secret() {
  const s = process.env.JWT_SECRET;
  if (s && s.length >= 32) return s;
  if (isLive()) throw new Error("JWT_SECRET must be set (32+ characters) in production");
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
    if (password.length < 8 || /^change-?me/i.test(password)) {
      console.warn(`[admin] ${email}: no account and no real initial password (8+ chars, not the example) in ADMIN_ACCOUNTS - skipped`);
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
  const token = jwt.sign({ sub: user._id, v: user.sessionVersion ?? 0 }, secret(), { expiresIn: `${SESSION_DAYS}d`, jwtid: randomUUID() });
  const options = { httpOnly: true, sameSite: "lax", secure: isLive(), path: "/" };
  res.cookie(SESSION_COOKIE, token, { ...options, maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000 });
  const ids = [user.email, user.phoneVerified && user.phone].filter(Boolean).map(deviceId);
  res.cookie(DEVICE_COOKIE, jwt.sign({ ids }, secret(), { expiresIn: `${DEVICE_DAYS}d`, audience: "device" }), { ...options, maxAge: DEVICE_DAYS * 24 * 60 * 60 * 1000 });
}

const deviceId = (id) => createHmac("sha256", secret()).update(`device:${id}`).digest("hex").slice(0, 32);

/**
 * Has somebody signed in to this account (email or mobile number) in this browser before? It gives no access.
 * It only means that a stranger's wrong passwords can't lock the owner out.
 */
export function knownDevice(req, id) {
  try {
    return jwt.verify(req.cookies?.[DEVICE_COOKIE] ?? "", secret(), { audience: "device" }).ids.includes(deviceId(id));
  } catch {
    return false;
  }
}

/** Signing out ends this session on the server too, so a copy of its cookie is worth nothing any more. */
export async function endSession(req) {
  if (!req.user) return;
  const { jti, exp } = jwt.decode(req.cookies[SESSION_COOKIE]) ?? {};
  if (!jti) return; // signed in before sessions had an id
  const ended = collection("ended_sessions");
  const now = Date.now() / 1000;
  for (const s of await ended.find({})) if (s.exp < now) await ended.deleteOne({ _id: s._id }); // expired by themselves
  await ended.insertOne({ _id: jti, exp }).catch((err) => err.code !== 11000 && Promise.reject(err)); // signed out twice
}

export function clearSession(res) {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}

export function publicUser(u) {
  if (!u) return null;
  const { passwordHash, sessionVersion, ...rest } = u;
  return rest;
}

/** Attaches req.user (or null) from the session cookie. Never throws. */
export async function attachUser(req, _res, next) {
  req.user = null;
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) {
    try {
      const { sub, v = 0, jti } = jwt.verify(token, secret());
      const ended = jti && (await collection("ended_sessions").findOne({ _id: jti }));
      const user = sub && !ended ? await collection("users").findOne({ _id: sub }) : null;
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
