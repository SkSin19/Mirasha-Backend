// One-time codes sent by SMS, for signing in, registering, resetting a password and confirming a
// mobile number. The code is made and checked here; MSG91 only delivers it. Set MSG91_AUTH_KEY and
// MSG91_TEMPLATE_ID to switch it on. Without them the site keeps working with email and password.
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";
import { collection } from "./store/index.js";
import { secret } from "./auth.js";
import { isLive } from "./config/db.js";

const env = (k) => (process.env[k] ?? "").trim();
const fail = (status, message, code) => Object.assign(new Error(message), { status, code });

const VALID_MIN = 10;
const RESEND_SEC = 45;
const MAX_TRIES = 5;
const MAX_PER_HOUR = 5; // per mobile number
const MAX_PER_DAY = Number(env("OTP_DAILY_LIMIT") || 500); // whole site: a ceiling on the SMS bill

// OTP_TEST=true prints codes in the server log instead of sending them. Never works in production.
const testMode = () => env("OTP_TEST") === "true" && !isLive();
export const otpEnabled = () => testMode() || Boolean(env("MSG91_AUTH_KEY") && env("MSG91_TEMPLATE_ID"));

/** "+91 98765 43210" -> "9876543210"; "" when it isn't an Indian mobile number */
export function cleanPhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "").replace(/^(0091|91|0)(?=[6-9]\d{9}$)/, "");
  return /^[6-9]\d{9}$/.test(digits) ? digits : "";
}

const hash = (phone, purpose, code) => createHmac("sha256", secret()).update(`${phone}:${purpose}:${code}`).digest("hex");

async function deliver(phone, code) {
  if (testMode()) return console.log(`[otp] TEST code for ${phone}: ${code}`);
  const url = `https://control.msg91.com/api/v5/otp?${new URLSearchParams({ template_id: env("MSG91_TEMPLATE_ID"), mobile: `91${phone}`, otp: code, otp_expiry: String(VALID_MIN) })}`;
  let body = null;
  try {
    const res = await fetch(url, { method: "POST", headers: { authkey: env("MSG91_AUTH_KEY"), "Content-Type": "application/json" }, body: "{}", signal: AbortSignal.timeout(12000) });
    body = await res.json().catch(() => null);
    if (res.ok && body?.type === "success") return;
  } catch (err) {
    body = { message: err.message };
  }
  console.error("[otp] not sent:", String(body?.message ?? "no answer").slice(0, 200));
  throw fail(502, "We couldn't send the code right now. Please try again in a minute.");
}

// One request at a time. Many guesses sent at the same moment would otherwise all be compared before the first
// one is counted, and several codes would go out at once.
let line = Promise.resolve();
const inTurn = (job) => (...args) => {
  const run = line.then(() => job(...args));
  line = run.catch(() => {});
  return run;
};

/** Checks the limits and saves a new code. Sending it happens outside the queue: the SMS service can be slow. */
const newCode = inTurn(async (phone, purpose) => {
  const otps = collection("otps");
  const now = Date.now();
  const all = await otps.find({});
  // old records are only kept for the hourly and daily limits
  for (const o of all) if (now - o.sentAt > 24 * 3600e3) await otps.deleteOne({ _id: o._id });
  const mine = all.filter((o) => o.phone === phone && now - o.sentAt < 3600e3);
  const last = Math.max(0, ...mine.map((o) => o.sentAt));
  if (now - last < RESEND_SEC * 1000) throw fail(429, `Please wait ${Math.ceil((RESEND_SEC * 1000 - (now - last)) / 1000)} seconds before asking for a new code.`);
  if (mine.length >= MAX_PER_HOUR) throw fail(429, "Too many codes for this number. Please try again in an hour.");
  if (all.filter((o) => now - o.sentAt < 24 * 3600e3).length >= MAX_PER_DAY) {
    console.error("[otp] daily limit reached (OTP_DAILY_LIMIT)");
    throw fail(429, "We can't send more codes right now. Please try again later or sign in with your password.");
  }
  const code = String(randomInt(0, 1e6)).padStart(6, "0");
  for (const o of mine) if (o.purpose === purpose) await otps.updateOne({ _id: o._id }, { used: true }); // only the newest code works
  const saved = await otps.insertOne({ phone, purpose, hash: hash(phone, purpose, code), sentAt: now, expiresAt: now + VALID_MIN * 60e3, tries: 0, used: false });
  return { code, saved };
});

export async function sendOtp(phone, purpose) {
  if (!otpEnabled()) throw fail(503, "Codes by SMS aren't switched on yet.");
  const { code, saved } = await newCode(phone, purpose);
  try {
    await deliver(phone, code);
  } catch (err) {
    await collection("otps").deleteOne({ _id: saved._id });
    throw err;
  }
  return { resendIn: RESEND_SEC };
}

export const checkOtp = inTurn(async (phone, purpose, code) => {
  const otps = collection("otps");
  const current = (await otps.find({ phone, purpose, used: false })).sort((a, b) => b.sentAt - a.sentAt)[0];
  if (!current || current.expiresAt < Date.now()) throw fail(400, "This code has expired. Please ask for a new one.");
  if (current.tries >= MAX_TRIES) throw fail(429, "Too many wrong tries. Please ask for a new code.");
  await otps.updateOne({ _id: current._id }, { tries: current.tries + 1 });
  const given = Buffer.from(hash(phone, purpose, String(code ?? "").replace(/\D/g, "")));
  if (!timingSafeEqual(given, Buffer.from(current.hash))) throw fail(400, "That code isn't right. Please check it and try again.");
  await otps.updateOne({ _id: current._id }, { used: true });
});

/** Proof that this number was confirmed, handed to the next step of the form. */
export const phoneTicket = (phone, purpose, extra = {}) => jwt.sign({ phone, purpose, ...extra }, secret(), { expiresIn: "20m", audience: "phone" });

export function readTicket(ticket, purpose) {
  try {
    const t = jwt.verify(String(ticket ?? ""), secret(), { audience: "phone" });
    if (t.purpose === purpose) return t;
  } catch {}
  throw fail(400, "Please confirm your mobile number again.", "ticket_expired");
}
