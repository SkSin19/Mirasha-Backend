// The addresses saved on a customer's account: one list for the navbar, checkout and profile.
import { randomUUID } from "node:crypto";
import { collection } from "./store/index.js";
import { cleanPhone } from "./otp.js";

const MAX = 10;
const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max) => String(v ?? "").trim().slice(0, max);

/** Up to 10 clean addresses, exactly one of them the default. */
export function cleanAddresses(list) {
  const out = list.slice(0, MAX).map((a) => ({
    id: text(a?.id, 40) || randomUUID(),
    label: text(a?.label, 30),
    name: text(a?.name, 80),
    phone: cleanPhone(a?.phone),
    line1: text(a?.line1, 200),
    line2: text(a?.line2, 200),
    city: text(a?.city, 80),
    state: text(a?.state, 60),
    pincode: text(a?.pincode, 6),
    isDefault: Boolean(a?.isDefault),
  }));
  for (const a of out) if (!a.line1 || !a.city || !a.state || !/^[1-9]\d{5}$/.test(a.pincode)) throw fail(400, "Please complete the address: street, city, state and a 6-digit PIN code.");
  const chosen = Math.max(0, out.findIndex((a) => a.isDefault));
  return out.map((a, i) => ({ ...a, isDefault: i === chosen }));
}

const plain = (...parts) => parts.join(" ").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
const place = (a) => plain(a.line1, a.line2, a.pincode);

// one at a time, so two requests at once can't save the same address twice
let line = Promise.resolve();

/**
 * Adds an address to the account and answers with its id. One that is already there is reused.
 * `fromOrder`: the address came back with an order, so it only has to be the same place.
 */
export function saveAddress(userId, address, { fromOrder = false } = {}) {
  const job = async () => {
    const users = collection("users");
    const user = await users.findOne({ _id: userId });
    if (!user) throw fail(404, "Account not found");
    const [next] = cleanAddresses([{ ...address, id: "" }]);
    const list = user.addresses ?? [];
    const same = list.find((a) => a.id && place(a) === place(next) && (fromOrder || !a.name || !next.name || plain(a.name) === plain(next.name)));
    if (same && fromOrder) return { user, id: same.id };
    if (!same && list.length >= MAX) throw fail(409, `You can save up to ${MAX} addresses. Please remove one first.`);
    const id = same?.id ?? next.id;
    const makeDefault = Boolean(address.isDefault);
    const saved = same ? { ...same, name: next.name || same.name, phone: next.phone || same.phone, label: next.label || same.label } : { ...next, isDefault: false };
    const all = same ? list.map((a) => (a.id === id ? saved : a)) : [...list, saved];
    const addresses = cleanAddresses(makeDefault ? all.map((a) => ({ ...a, isDefault: a.id === id })) : all);
    return { user: await users.updateOne({ _id: userId }, { addresses }), id };
  };
  const run = line.then(job, job);
  line = run.catch(() => {});
  return run;
}
