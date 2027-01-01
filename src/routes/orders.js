import { Router } from "express";
import { collection } from "../store/index.js";
import { getProductsBySlugs } from "../repositories/productRepo.js";
import { requireUser } from "../auth.js";
import { nextOrderNumber } from "../orders.js";
import { cleanAddresses, saveAddress } from "../addresses.js";
import { cleanPhone } from "../otp.js";
import { shopifyEnabled } from "../shopify.js";
import { email, personName } from "../validate.js";
import { perVisitor } from "../limits.js";
import { queue } from "../turn.js";

const router = Router();

const fail = (status, message) => Object.assign(new Error(message), { status });

async function shippingRules() {
  const s = (await collection("settings").findOne({ key: "site" })) ?? {};
  return { freeAbove: s.freeShippingAbove ?? 799, fee: s.shippingFee ?? 69 };
}

const savingOf = (coupon, subtotal) => (coupon.type === "flat" ? Math.min(coupon.value, subtotal) : Math.round((subtotal * coupon.value) / 100));

/** Why this coupon can't be used on this cart, or null when it can. */
async function couponProblem(coupon, { subtotal, itemCount, user }) {
  if (subtotal < (coupon.minOrder ?? 0)) return `Add items worth ₹${coupon.minOrder - subtotal} more to use ${coupon.code}`;
  if (itemCount < (coupon.minItems ?? 0)) return `${coupon.code} needs at least ${coupon.minItems} items in your cart`;
  // by account or by email: an order can come in without being linked to the account
  if (coupon.firstOrderOnly && user && (await collection("orders").find({})).some((o) => o.userId === user._id || o.customer?.email?.toLowerCase() === user.email)) return `${coupon.code} is only valid on your first order`;
  return null;
}

/** Validates a coupon against the priced cart. Returns { coupon, discount } or throws. */
async function applyCoupon(code, cart) {
  const coupon = await collection("coupons").findOne({ code: String(code).trim().toUpperCase() });
  if (!coupon) throw Object.assign(fail(400, "This coupon code isn't valid"), { code: "unknown_coupon" });
  if (!coupon.active) throw fail(400, "This coupon code isn't valid");
  const problem = await couponProblem(coupon, cart);
  if (problem) throw fail(400, problem);
  return { coupon: { code: coupon.code, description: coupon.description }, discount: savingOf(coupon, cart.subtotal) };
}

// Prices are always recomputed here from the catalogue - never trust client totals.
export async function priceCart(items = [], { couponCode, user } = {}) {
  if (!Array.isArray(items) || items.length === 0) throw fail(400, "Cart is empty");
  if (items.length > 100) throw fail(400, "There are too many different items in your cart.");
  if (!items.every((i) => i && typeof i.slug === "string" && typeof i.sku === "string")) throw fail(400, "Something in your cart isn't valid. Please remove it and add it again.");

  const products = await getProductsBySlugs([...new Set(items.map((i) => i.slug))]);
  const wanted = new Map(); // the same size can come on several lines; together they must not exceed the limits
  const lines = items.map(({ slug, sku, quantity }) => {
    const product = products.find((p) => p.slug === slug);
    const variant = product?.variants.find((v) => v.sku === sku);
    const qty = Math.floor(Number(quantity));
    if (!variant || !(qty >= 1 && qty <= 20)) throw fail(400, `Invalid item: ${slug}/${sku}`);
    const all = (wanted.get(variant) ?? 0) + qty;
    wanted.set(variant, all);
    if (all > 20) throw fail(400, `You can order up to 20 of ${product.name} at once.`);
    if (variant.stock < all) throw fail(409, `${product.name} is out of stock`);
    return { slug, name: product.name, sku, label: variant.label, unitPrice: variant.price, quantity: qty, lineTotal: variant.price * qty };
  });

  const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  const itemCount = lines.reduce((s, l) => s + l.quantity, 0);
  const { coupon, discount } = couponCode ? await applyCoupon(couponCode, { subtotal, itemCount, user }) : { coupon: null, discount: 0 };
  const { freeAbove, fee } = await shippingRules();
  const afterDiscount = subtotal - discount;
  const shipping = afterDiscount >= freeAbove ? 0 : fee;
  return { items: lines, subtotal, discount, coupon, shipping, total: afterDiscount + shipping, currency: "INR" };
}

// secret coupons can't be found by trying: 40 wrong codes in 15 minutes
const couponLimiter = perVisitor(40, 15, { skip: (req) => !req.body?.couponCode, skipSuccessfulRequests: true, message: { error: "Too many coupon codes tried - please try again in a few minutes." } });

router.post("/cart/quote", couponLimiter, async (req, res) => {
  res.json(await priceCart(req.body?.items, { couponCode: req.body?.couponCode, user: req.user }));
});

/** Every coupon a shopper may see, with what it saves on this cart or why it can't be used. Best first. */
router.post("/cart/coupons", async (req, res) => {
  const { subtotal, items } = await priceCart(req.body?.items);
  const cart = { subtotal, itemCount: items.reduce((s, l) => s + l.quantity, 0), user: req.user };
  const coupons = (await collection("coupons").find({ active: true })).filter((c) => !c.hidden);
  const list = await Promise.all(
    coupons.map(async (c) => {
      const reason = await couponProblem(c, cart);
      return { code: c.code, description: c.description ?? "", applicable: !reason, reason, saves: reason ? 0 : savingOf(c, subtotal) };
    })
  );
  res.json({ coupons: list.sort((a, b) => b.saves - a.saves) });
});

router.get("/coupons", async (_req, res) => {
  const coupons = (await collection("coupons").find({ active: true })).filter((c) => !c.hidden);
  res.json({ coupons: coupons.map((c) => ({ code: c.code, description: c.description ?? "" })) });
});

const newOrder = queue(); // two orders at once must not get the same number
const orderLimiter = perVisitor(15, 15, { message: { error: "Too many orders in a short time - please try again in a few minutes." } });

// The website's own checkout, for when no online payment is connected. With Shopify connected every order has to
// come from its payment page: one made here would look like a real order that is still to be paid.
// Buying requires an account (the storefront also sends signed-out shoppers to /login first).
router.post("/orders", requireUser, orderLimiter, async (req, res) => {
  if (shopifyEnabled()) throw fail(409, "Please go back to your cart and continue to payment there.");
  const quote = await priceCart(req.body?.items, { couponCode: req.body?.couponCode, user: req.user });
  const customer = { name: personName(req.body?.customer?.name), email: email(req.body?.customer?.email) || req.user.email, phone: cleanPhone(req.body?.customer?.phone) };
  if (!customer.name || !customer.phone) throw fail(400, "Please complete your contact and delivery details");
  const [{ line1, line2, city, state, pincode }] = cleanAddresses([req.body?.shippingAddress ?? {}]);
  const shippingAddress = { line1, line2, city, state, pincode };
  const order = await newOrder(async () => collection("orders").insertOne({
    orderNumber: await nextOrderNumber(),
    ...quote,
    userId: req.user?._id ?? null,
    customer,
    shippingAddress,
    status: "pending_payment",
    timeline: [{ status: "pending_payment", at: new Date().toISOString() }],
  }));

  // what they typed to order stays on their account until they remove it
  const saved = await saveAddress(req.user._id, { ...shippingAddress, name: customer.name, phone: customer.phone }).catch(() => null);

  // TODO(payments): create a Razorpay order for `order.total * 100` paise here and
  // return its id to the client; mark the order paid from the verified webhook.
  res.status(201).json({ order, addressId: saved?.id ?? null });
});

export default router;
