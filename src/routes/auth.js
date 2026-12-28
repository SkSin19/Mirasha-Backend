import { Router } from "express";
import rateLimit from "express-rate-limit";
import { collection } from "../store/index.js";
import { audit } from "../audit.js";
import { adminPath, clearSession, hashPassword, isAdminEmail, publicUser, requireUser, setSession, verifyPassword } from "../auth.js";
import { checkOtp, cleanPhone, otpEnabled, phoneTicket, readTicket, sendOtp } from "../otp.js";
import { cleanAddresses, saveAddress } from "../addresses.js";
import { deleteReview } from "../reviews.js";
import { refreshSite } from "../site-refresh.js";
import { claimOrders, detailsForPhone } from "../orders.js";

const router = Router();

// Slow down password guessing: 10 attempts per 15 minutes per IP.
const limiter = (limit) => rateLimit({ windowMs: 15 * 60 * 1000, limit, standardHeaders: true, legacyHeaders: false, message: { error: "Too many attempts - try again in a few minutes." } });
const authLimiter = limiter(10);
const sendLimiter = limiter(8);
const verifyLimiter = limiter(20);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
const text = (v, max = 120) => String(v ?? "").trim().slice(0, max);

function sessionPayload(user) {
  const admin = isAdminEmail(user.email);
  // adminPath is only ever revealed to admins, so the panel's URL never ships in the public bundle
  return { user: publicUser(user), isAdmin: admin, ...(admin ? { adminPath: adminPath() } : {}) };
}

/** The account that has confirmed this mobile number. A number somebody only typed doesn't count. */
const ownerOf = (phone) => collection("users").findOne({ phone, phoneVerified: true });

// Which sign-in options to show.
router.get("/auth/config", (_req, res) => res.json({ otp: otpEnabled() }));

// ---------- one-time codes ----------

const PURPOSES = new Set(["login", "register", "reset", "verify"]);

function phoneRequest(req) {
  const phone = cleanPhone(req.body?.phone);
  const purpose = String(req.body?.purpose ?? "");
  if (!phone) throw fail(400, "Please enter a valid 10-digit mobile number");
  if (!PURPOSES.has(purpose)) throw fail(400, "Unknown request");
  if (purpose === "verify" && !req.user) throw fail(401, "Please sign in");
  return { phone, purpose };
}

router.post("/auth/otp/send", sendLimiter, async (req, res) => {
  const { phone, purpose } = phoneRequest(req);
  const owner = await ownerOf(phone);
  if (purpose === "login" || purpose === "reset") {
    if (!owner) throw fail(404, purpose === "login" ? "No account with this mobile number yet. Let's create one." : "No account has confirmed this mobile number. Message us on WhatsApp and we'll help you get back in.", "no_account");
    if (owner.blocked) throw fail(403, "This account has been disabled. Please contact support.");
    // staff accounts control the whole shop, so an SMS alone is never enough for them
    if (isAdminEmail(owner.email)) throw fail(403, "Please sign in with your email and password.");
  }
  if (purpose === "register" && owner) throw fail(409, "You already have an account with this mobile number - sign in instead.", "account_exists");
  if (purpose === "verify" && owner && owner._id !== req.user._id) throw fail(409, "This mobile number belongs to another account.");
  res.json(await sendOtp(phone, purpose));
});

router.post("/auth/otp/verify", verifyLimiter, async (req, res) => {
  const { phone, purpose } = phoneRequest(req);
  await checkOtp(phone, purpose, req.body?.code);
  const users = collection("users");
  if (purpose === "register") return res.json({ ticket: phoneTicket(phone, "register"), details: await detailsForPhone(phone) });
  if (purpose === "verify") {
    const clash = await ownerOf(phone);
    if (clash && clash._id !== req.user._id) throw fail(409, "This mobile number belongs to another account.");
    const user = await users.updateOne({ _id: req.user._id }, { phone, phoneVerified: true });
    await claimOrders(user);
    return res.json(sessionPayload(user));
  }
  const user = await ownerOf(phone);
  if (!user || user.blocked || isAdminEmail(user.email)) throw fail(403, "Please sign in with your email and password.");
  if (purpose === "reset") return res.json({ ticket: phoneTicket(phone, "reset", { user: user._id, version: user.sessionVersion ?? 0 }) });
  await users.updateOne({ _id: user._id }, { lastLoginAt: new Date().toISOString() });
  setSession(res, user);
  res.json(sessionPayload(user));
});

router.post("/auth/reset", authLimiter, async (req, res) => {
  const ticket = readTicket(req.body?.ticket, "reset");
  const password = String(req.body?.password ?? "");
  if (password.length < 8) throw fail(400, "Password must be at least 8 characters");
  const users = collection("users");
  const before = await users.findOne({ _id: ticket.user });
  // the version changes with the password, so a ticket works only once
  if (!before || before.blocked || (before.sessionVersion ?? 0) !== ticket.version) throw fail(400, "Please confirm your mobile number again.", "ticket_expired");
  const user = await users.updateOne({ _id: before._id }, { passwordHash: await hashPassword(password), sessionVersion: ticket.version + 1 });
  setSession(res, user);
  res.json(sessionPayload(user));
});

// ---------- email and password ----------

router.post("/auth/register", authLimiter, async (req, res) => {
  const name = text(req.body?.name, 80);
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const password = String(req.body?.password ?? "");
  let phone = cleanPhone(req.body?.phone);
  let phoneVerified = false;
  if (otpEnabled()) {
    phone = readTicket(req.body?.ticket, "register").phone;
    phoneVerified = true;
    if (await ownerOf(phone)) throw fail(409, "You already have an account with this mobile number - sign in instead.", "account_exists");
  }
  if (name.length < 2) return res.status(400).json({ error: "Please enter your name" });
  if (!phone) return res.status(400).json({ error: "Please enter a valid 10-digit mobile number" });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Please enter a valid email" });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });

  const users = collection("users");
  // code lets the form switch to "Sign in" with the details already filled in
  if (await users.findOne({ email })) return res.status(409).json({ error: "You already have an account with this email - sign in instead.", code: "email_exists" });
  const address = phoneVerified ? (await detailsForPhone(phone))?.address : null;
  let addresses = [];
  try {
    if (address) addresses = cleanAddresses([{ ...address, name, phone }]);
  } catch {} // an incomplete old address is simply not taken over
  const user = await users.insertOne({ name, email, phone, phoneVerified, passwordHash: await hashPassword(password), blocked: false, addresses, wishlist: [] });
  await claimOrders(user);
  setSession(res, user);
  res.status(201).json(sessionPayload(user));
});

router.post("/auth/login", authLimiter, async (req, res) => {
  const id = String(req.body?.email ?? "").trim().toLowerCase();
  const password = String(req.body?.password ?? "");
  const phone = cleanPhone(id);
  if (!phone && !EMAIL_RE.test(id)) return res.status(400).json({ error: "Please enter your email or 10-digit mobile number" });
  const user = phone ? await ownerOf(phone) : await collection("users").findOne({ email: id });
  // Unknown email: tell the form, so it can move the details to "Create account".
  // (This does reveal whether an email is registered; the rate limiter above slows probing.)
  if (!user) return res.status(401).json({ error: `No account found with this ${phone ? "mobile number" : "email"} - create one below.`, code: "no_account" });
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

/** Keeps the "latest offers" list in step with what the customer chose in their account. */
async function setSubscribed(user, on) {
  const subscribers = collection("subscribers");
  const existing = await subscribers.findOne({ email: user.email });
  const now = new Date().toISOString();
  if (existing) {
    if ((existing.status === "subscribed") !== on) await subscribers.updateOne({ _id: existing._id }, on ? { status: "subscribed", subscribedAt: now } : { status: "unsubscribed" });
  } else if (on) await subscribers.insertOne({ email: user.email, status: "subscribed", source: "account", userId: user._id, subscribedAt: now });
}

/** Signs out every other browser and phone. */
router.post("/auth/signout-others", requireUser, async (req, res) => {
  const user = await collection("users").updateOne({ _id: req.user._id }, { sessionVersion: (req.user.sessionVersion ?? 0) + 1 });
  setSession(res, user);
  res.json(sessionPayload(user));
});

/** Deletes the account and the reviews and photos it posted. Orders stay in the shop's books, as tax law requires. */
router.post("/auth/delete", authLimiter, requireUser, async (req, res) => {
  if (isAdminEmail(req.user.email)) throw fail(403, "Admin accounts can't be deleted here.");
  if (!(await verifyPassword(String(req.body?.password ?? ""), req.user.passwordHash))) throw fail(400, "Incorrect password. Please try again.");
  const listed = await collection("subscribers").findOne({ email: req.user.email });
  if (listed) await collection("subscribers").deleteOne({ _id: listed._id });
  const posted = await collection("reviews").find({ userId: req.user._id });
  for (const r of posted) await deleteReview(r._id);
  if (posted.length) void refreshSite();
  if (req.user.phoneVerified) await collection("whatsapp_chats").deleteOne({ phone: `91${req.user.phone}` });
  await collection("users").deleteOne({ _id: req.user._id });
  clearSession(res);
  res.json({ ok: true });
});

/** Saves one more delivery address, from the checkout or the profile. */
router.post("/auth/addresses", requireUser, async (req, res) => {
  const { user, id } = await saveAddress(req.user._id, req.body?.address ?? {});
  res.status(201).json({ ...sessionPayload(user), addressId: id });
});

router.put("/auth/me", requireUser, async (req, res) => {
  const set = {};
  if (typeof req.body?.name === "string" && req.body.name.trim().length >= 2) set.name = text(req.body.name, 80);
  if (typeof req.body?.phone === "string") {
    const phone = cleanPhone(req.body.phone);
    if (!phone) throw fail(400, "Please enter a valid 10-digit mobile number");
    if (phone !== req.user.phone) {
      if (otpEnabled()) throw fail(400, "Please confirm the new number with a code first.");
      Object.assign(set, { phone, phoneVerified: false });
    }
  }
  if (typeof req.body?.altPhone === "string") {
    const altPhone = cleanPhone(req.body.altPhone);
    if (req.body.altPhone.trim() && !altPhone) throw fail(400, "Please enter a valid 10-digit alternate number, or leave it empty");
    set.altPhone = altPhone || "";
  }
  if (typeof req.body?.birthday === "string") {
    const day = req.body.birthday.trim();
    const at = Date.parse(day);
    if (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !(at > Date.parse("1900-01-01") && at < Date.now()))) throw fail(400, "Please enter a valid date of birth, or leave it empty");
    set.birthday = day;
  }
  if (["", "female", "male", "other"].includes(req.body?.gender)) set.gender = req.body.gender;
  if (req.body?.offers && typeof req.body.offers === "object") {
    set.offers = { email: Boolean(req.body.offers.email), whatsapp: Boolean(req.body.offers.whatsapp) };
    await setSubscribed(req.user, set.offers.email);
  }
  if (Array.isArray(req.body?.addresses)) set.addresses = cleanAddresses(req.body.addresses);
  if (Array.isArray(req.body?.wishlist)) set.wishlist = [...new Set(req.body.wishlist.map((s) => text(s, 120)))].slice(0, 100);
  if (req.body?.newPassword) {
    if (!(await verifyPassword(String(req.body.currentPassword ?? ""), req.user.passwordHash))) {
      return res.status(400).json({ error: "Current password is incorrect" });
    }
    if (String(req.body.newPassword).length < 8) return res.status(400).json({ error: "New password must be at least 8 characters" });
    set.passwordHash = await hashPassword(String(req.body.newPassword));
    set.sessionVersion = (req.user.sessionVersion ?? 0) + 1; // signs out every other device
  }
  const user = await collection("users").updateOne({ _id: req.user._id }, set);
  if (set.passwordHash) setSession(res, user);
  res.json(sessionPayload(user));
});

export default router;
