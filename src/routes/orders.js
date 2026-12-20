import { Router } from "express";
import { randomUUID } from "node:crypto";
import { collection } from "../store/index.js";
import { getProductsBySlugs } from "../repositories/productRepo.js";
import { requireUser } from "../auth.js";

const router = Router();

const fail = (status, message) => Object.assign(new Error(message), { status });

async function shippingRules() {
  const s = (await collection("settings").findOne({ key: "site" })) ?? {};
  return { freeAbove: s.freeShippingAbove ?? 499, fee: s.shippingFee ?? 49 };
}

/** Validates a coupon against the priced cart. Returns { coupon, discount } or throws. */
async function applyCoupon(code, { subtotal, itemCount, user }) {
  const coupon = await collection("coupons").findOne({ code: String(code).trim().toUpperCase() });
  if (!coupon || !coupon.active) throw fail(400, "This coupon code isn't valid");
  if (subtotal < (coupon.minOrder ?? 0)) throw fail(400, `Add items worth ₹${coupon.minOrder - subtotal} more to use ${coupon.code}`);
  if (itemCount < (coupon.minItems ?? 0)) throw fail(400, `${coupon.code} needs at least ${coupon.minItems} items in your cart`);
  if (coupon.firstOrderOnly && user && (await collection("orders").count({ userId: user._id })) > 0) {
    throw fail(400, `${coupon.code} is only valid on your first order`);
  }
  const discount = coupon.type === "flat" ? Math.min(coupon.value, subtotal) : Math.round((subtotal * coupon.value) / 100);
  return { coupon: { code: coupon.code, description: coupon.description }, discount };
}

// Prices are always recomputed here from the catalogue - never trust client totals.
export async function priceCart(items = [], { couponCode, user } = {}) {
  if (!Array.isArray(items) || items.length === 0) throw fail(400, "Cart is empty");

  const products = await getProductsBySlugs([...new Set(items.map((i) => i.slug))]);
  const lines = items.map(({ slug, sku, quantity }) => {
    const product = products.find((p) => p.slug === slug);
    const variant = product?.variants.find((v) => v.sku === sku);
    const qty = Math.floor(Number(quantity));
    if (!variant || !(qty >= 1 && qty <= 20)) throw fail(400, `Invalid item: ${slug}/${sku}`);
    if (variant.stock < qty) throw fail(409, `${product.name} is out of stock`);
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

router.post("/cart/quote", async (req, res) => {
  res.json(await priceCart(req.body?.items, { couponCode: req.body?.couponCode, user: req.user }));
});

// Buying requires an account (the storefront also sends signed-out shoppers to /login first).
router.post("/orders", requireUser, async (req, res) => {
  const quote = await priceCart(req.body?.items, { couponCode: req.body?.couponCode, user: req.user });
  const { customer, shippingAddress } = req.body ?? {};
  if (!customer?.name || !customer?.phone || !shippingAddress?.line1 || !shippingAddress?.pincode) throw fail(400, "Please complete your contact and delivery details");
  const order = await collection("orders").insertOne({
    orderNumber: `MIR-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`,
    ...quote,
    userId: req.user?._id ?? null,
    customer: { name: String(customer.name), email: String(customer.email ?? ""), phone: String(customer.phone) },
    shippingAddress,
    status: "pending_payment",
    timeline: [{ status: "pending_payment", at: new Date().toISOString() }],
  });

  // TODO(payments): create a Razorpay order for `order.total * 100` paise here and
  // return its id to the client; mark the order paid from the verified webhook.
  res.status(201).json({ order });
});

export default router;
