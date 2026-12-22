// Keeps the website's coupons and Shopify's discount codes in step.
// Saving a coupon in our admin creates or updates the code with the same name in Shopify;
// switching it off or deleting it deactivates the code there (never deletes it).
// Changes made to those codes in Shopify come back the same way (pullCoupons).
// Uses the same connection, on/off switch and retry timer as the product sync.
import { randomUUID } from "node:crypto";
import { collection } from "./store/index.js";
import { admin, check, grantedScopes, queue, syncEnabled } from "./shopify-sync.js";

const fail = (status, message) => Object.assign(new Error(message), { status });
const SCOPE = "write_discounts";
const NO_PERMISSION = "The Shopify app isn't allowed to change discounts yet. Add the write_discounts permission to it and approve it on the store.";

// ---------- state: which coupons still have to reach Shopify ----------

const stateOf = (couponId) => collection("shopify_coupons").findOne({ couponId });

async function saveState(couponId, set) {
  const col = collection("shopify_coupons");
  return (await col.findOne({ couponId })) ? col.updateOne({ couponId }, set) : col.insertOne({ couponId, ...set });
}

// ---------- the rules of a coupon, in one shape for both sides ----------

const terms = (c) => ({
  code: String(c.code ?? "").trim().toUpperCase(),
  type: c.type === "flat" ? "flat" : "percent",
  value: Number(c.value ?? 0),
  minOrder: Number(c.minOrder ?? 0) || 0,
  minItems: Number(c.minItems ?? 0) || 0,
  once: Boolean(c.firstOrderOnly),
  active: c.active !== false,
});

const DISCOUNT = `
  __typename
  ... on DiscountCodeBasic {
    status appliesOncePerCustomer
    codes(first: 1) { nodes { code } }
    customerGets { value { __typename ... on DiscountPercentage { percentage } ... on DiscountAmount { amount { amount } } } }
    minimumRequirement { __typename ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity } ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } } }
  }
  ... on DiscountCodeBxgy { codes(first: 1) { nodes { code } } }
  ... on DiscountCodeFreeShipping { codes(first: 1) { nodes { code } } }
  ... on DiscountCodeApp { codes(first: 1) { nodes { code } } }`;

function theirTerms(node) {
  const d = node.codeDiscount;
  const code = d.codes?.nodes[0]?.code ?? "";
  if (d.__typename !== "DiscountCodeBasic") return { code, other: true };
  const value = d.customerGets.value;
  const min = d.minimumRequirement;
  return {
    code: code.toUpperCase(),
    type: value.__typename === "DiscountAmount" ? "flat" : value.__typename === "DiscountPercentage" ? "percent" : "other",
    // Shopify stores 15% as 0.15
    value: value.__typename === "DiscountAmount" ? Number(value.amount.amount) : Math.round(Number(value.percentage ?? 0) * 10000) / 100,
    minOrder: Number(min?.greaterThanOrEqualToSubtotal?.amount ?? 0),
    minItems: Number(min?.greaterThanOrEqualToQuantity ?? 0),
    once: d.appliesOncePerCustomer,
    active: d.status === "ACTIVE",
  };
}

const rupees = (n) => (n ? `₹${n}` : "none");
const amount = (t) => (t.type === "flat" ? `₹${t.value} off` : t.type === "percent" ? `${t.value}% off` : "another kind of discount");

function differences(ours, theirs) {
  if (theirs.other) return [{ what: "Kind", website: amount(ours), shopify: "another kind of discount" }];
  // a coupon that is off on both sides can't be used, so its other rules don't matter
  if (!ours.active && !theirs.active) return [];
  const out = [];
  const add = (what, website, shopify) => website !== shopify && out.push({ what, website, shopify });
  add("Code", ours.code, theirs.code);
  add("Discount", amount(ours), amount(theirs));
  add("Minimum order", rupees(ours.minOrder), rupees(theirs.minOrder));
  add("Minimum items", ours.minItems || "none", theirs.minItems || "none");
  add("One use per customer", ours.once ? "yes" : "no", theirs.once ? "yes" : "no");
  add("Live", ours.active ? "yes" : "no", theirs.active ? "yes" : "no");
  return out;
}

// ---------- sending ----------

async function findDiscount({ id, codes }) {
  if (id) {
    const { codeDiscountNode } = await admin(`query couponById($id: ID!) { codeDiscountNode(id: $id) { id codeDiscount { ${DISCOUNT} } } }`, { id });
    if (codeDiscountNode) return codeDiscountNode;
  }
  for (const code of new Set(codes.filter(Boolean))) {
    const { codeDiscountNodeByCode } = await admin(`query couponByCode($code: String!) { codeDiscountNodeByCode(code: $code) { id codeDiscount { ${DISCOUNT} } } }`, { code });
    if (codeDiscountNodeByCode) return codeDiscountNodeByCode;
  }
  return null;
}

async function deactivate(node) {
  const r = await admin(`mutation couponOff($id: ID!) { discountCodeDeactivate(id: $id) { userErrors { field message } } }`, { id: node.id });
  check(r.discountCodeDeactivate);
}

function validate(t) {
  if (!t.code) throw fail(400, "The coupon has no code.");
  if (!(t.value > 0)) throw fail(400, "The coupon's value must be more than 0.");
  if (t.type === "percent" && t.value > 100) throw fail(400, "A percentage coupon can't be more than 100%.");
  if (t.minOrder > 0 && t.minItems > 1) throw fail(400, "Shopify allows a minimum order or a minimum number of items, not both. Set one of them to 0.");
}

async function send(coupon, state) {
  const t = terms(coupon);
  const existing = await findDiscount({ id: state.shopifyId, codes: [t.code, state.oldCode] });
  const theirs = existing && theirTerms(existing);
  if (theirs?.other) throw fail(409, `${t.code} already exists in Shopify as another kind of discount. Rename one of them.`);
  if (!t.active) {
    if (theirs?.active) await deactivate(existing);
    return existing?.id ?? null;
  }
  validate(t);

  const input = {
    title: t.code,
    ...(theirs?.code === t.code ? {} : { code: t.code }),
    appliesOncePerCustomer: t.once,
    customerGets: { items: { all: true }, value: t.type === "flat" ? { discountAmount: { amount: t.value.toFixed(2), appliesOnEachItem: false } } : { percentage: t.value / 100 } },
    minimumRequirement: {
      quantity: { greaterThanOrEqualToQuantity: t.minItems > 1 ? String(t.minItems) : null },
      subtotal: { greaterThanOrEqualToSubtotal: t.minOrder > 0 ? t.minOrder.toFixed(2) : null },
    },
  };
  let node;
  if (existing) {
    const r = await admin(
      `mutation couponUpdate($id: ID!, $input: DiscountCodeBasicInput!) { discountCodeBasicUpdate(id: $id, basicCodeDiscount: $input) { codeDiscountNode { id codeDiscount { ${DISCOUNT} } } userErrors { field message } } }`,
      { id: existing.id, input }
    );
    node = check(r.discountCodeBasicUpdate).codeDiscountNode;
  } else {
    if (!t.minOrder && t.minItems <= 1) delete input.minimumRequirement;
    const r = await admin(
      `mutation couponCreate($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { codeDiscountNode { id codeDiscount { ${DISCOUNT} } } userErrors { field message } } }`,
      { input: { ...input, startsAt: new Date().toISOString(), context: { all: "ALL" } } }
    );
    node = check(r.discountCodeBasicCreate).codeDiscountNode;
  }
  if (existing && node.codeDiscount.status !== "ACTIVE") {
    const r = await admin(`mutation couponOn($id: ID!) { discountCodeActivate(id: $id) { userErrors { field message } } }`, { id: node.id });
    check(r.discountCodeActivate);
  }
  // Money is involved, so make sure Shopify really stored the same rules.
  const wrong = differences({ ...t, minItems: t.minItems > 1 ? t.minItems : 0 }, { ...theirTerms(node), active: true });
  if (wrong.length) throw fail(409, `Shopify saved ${t.code} with a different ${wrong.map((w) => w.what.toLowerCase()).join(", ")}. Check it under Discounts in Shopify.`);
  return node.id;
}

const DONE = { status: "synced", error: null, oldCode: null };

function run(couponId) {
  return queue(async () => {
    const state = await stateOf(couponId);
    if (!state) return { ok: true };
    try {
      if (!(await grantedScopes()).has(SCOPE)) throw fail(403, NO_PERMISSION);
      const coupon = await collection("coupons").findOne({ _id: couponId });
      if (!coupon) {
        const found = await findDiscount({ id: state.shopifyId, codes: [state.oldCode] });
        if (found && theirTerms(found).active) await deactivate(found);
        await collection("shopify_coupons").deleteOne({ couponId });
        return { ok: true };
      }
      const shopifyId = await send(coupon, state);
      const sent = shopifyId && (await findDiscount({ id: shopifyId, codes: [] }));
      const again = (await stateOf(couponId))?.rev !== state.rev; // edited again meanwhile: its own run follows
      await saveState(couponId, { shopifyId, seen: sent ? theirTerms(sent) : null, ...(again ? {} : { ...DONE, syncedAt: new Date().toISOString() }) });
      return { ok: true };
    } catch (err) {
      console.error("[shopify-coupons]", err.message);
      await saveState(couponId, { status: "error", error: err.message });
      return { ok: false, error: err.message };
    }
  });
}

/** After a coupon was created or edited. Text-only edits don't concern Shopify. */
export async function couponSaved(coupon, before = null) {
  if (!(await syncEnabled())) return null;
  const waiting = ["waiting", "error"].includes((await stateOf(coupon._id))?.status);
  if (before && !waiting && JSON.stringify(terms(before)) === JSON.stringify(terms(coupon))) return null;
  const renamed = before && terms(before).code !== terms(coupon).code;
  await saveState(coupon._id, { status: "waiting", rev: randomUUID(), ...(renamed && { oldCode: terms(before).code }) });
  return run(coupon._id);
}

export async function couponDeleted(coupon) {
  if (!(await syncEnabled())) return null;
  await saveState(coupon._id, { status: "waiting", rev: randomUUID(), oldCode: terms(coupon).code });
  return run(coupon._id);
}

/** "Send to Shopify" on the sync page. Works before the sync is switched on, too. */
export async function pushCoupon(coupon) {
  await saveState(coupon._id, { status: "waiting", rev: randomUUID() });
  return run(coupon._id);
}

export async function retryCoupons() {
  for (const s of await collection("shopify_coupons").find({})) if (["error", "waiting"].includes(s.status)) await run(s.couponId);
}

// ---------- Shopify -> website ----------

/** "15% off when you buy 3 or more items" */
function describe(t) {
  const off = t.type === "flat" ? `₹${t.value} off` : `${t.value}% off`;
  if (t.minOrder > 0) return `${off} orders above ₹${t.minOrder.toLocaleString("en-IN")}`;
  if (t.minItems > 1) return `${off} when you buy ${t.minItems} or more items`;
  return t.once ? `${off} your first order` : off;
}

/** Applies what was changed in Shopify to our coupons. Called inside the sync's queue. */
export async function pullCoupons() {
  if (!(await grantedScopes()).has(SCOPE)) return [];
  const col = collection("coupons");
  const nodes = await listDiscounts();
  const log = [];
  for (const c of await col.find({})) {
    const state = await stateOf(c._id);
    if (["waiting", "error"].includes(state?.status)) continue; // our own edit goes first
    const node = nodes.find((n) => n.id === state?.shopifyId) ?? nodes.find((n) => theirTerms(n).code.toUpperCase() === terms(c).code);
    if (!node) {
      if (state?.seen && c.active !== false && !(await findDiscount({ id: state.shopifyId, codes: [] }))) {
        await col.updateOne({ _id: c._id }, { active: false });
        await saveState(c._id, { shopifyId: null, seen: null });
        log.push({ field: `Coupon ${c.code}: active`, from: true, to: false });
      }
      continue;
    }
    const now = theirTerms(node);
    if (now.other || now.type === "other") continue;
    const seen = state?.seen;
    if (!seen) {
      await saveState(c._id, { status: "synced", shopifyId: node.id, seen: now }); // first look: only remember
      continue;
    }
    const changed = Object.keys(now).filter((k) => now[k] !== seen[k]);
    if (!changed.length) continue;
    const field = { once: "firstOrderOnly" };
    const set = Object.fromEntries(changed.map((k) => [field[k] ?? k, now[k]]));
    if (set.code && (await col.findOne({ code: set.code }))) delete set.code;
    // the description repeats the rules, so it has to change with them
    if (changed.some((k) => ["type", "value", "minOrder", "minItems", "once"].includes(k))) set.description = describe(now);
    for (const k of Object.keys(set)) {
      if (c[k] === set[k]) delete set[k];
      else log.push({ field: `Coupon ${c.code}: ${k}`, from: c[k], to: set[k] });
    }
    if (Object.keys(set).length) await col.updateOne({ _id: c._id }, set);
    await saveState(c._id, { shopifyId: node.id, seen: now });
  }
  return log;
}

// ---------- compare screen ----------

async function listDiscounts() {
  const nodes = [];
  let after = null;
  do {
    const { codeDiscountNodes: page } = await admin(
      `query couponList($after: String) { codeDiscountNodes(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { id codeDiscount { ${DISCOUNT} } } } }`,
      { after }
    );
    nodes.push(...page.nodes);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return nodes;
}

export async function compareCoupons() {
  if (!(await grantedScopes()).has(SCOPE)) return { allowed: false, rows: [], onlyInShopify: [] };
  const nodes = await listDiscounts();
  const [coupons, states] = await Promise.all([collection("coupons").find({}), collection("shopify_coupons").find({})]);
  const linked = new Set();
  const rows = coupons.map((c) => {
    const ours = terms(c);
    const state = states.find((s) => s.couponId === c._id);
    const node = nodes.find((n) => n.id === state?.shopifyId) ?? nodes.find((n) => theirTerms(n).code.toUpperCase() === ours.code);
    if (node) linked.add(node.id);
    return {
      id: c._id,
      name: ours.code,
      error: state?.status === "error" ? state.error : null,
      // a coupon that's off doesn't need to exist in Shopify
      inShopify: Boolean(node) || !ours.active,
      differences: node ? differences({ ...ours, minItems: ours.minItems > 1 ? ours.minItems : 0 }, theirTerms(node)) : [],
    };
  });
  const onlyInShopify = nodes.filter((n) => !linked.has(n.id) && n.codeDiscount.status !== "EXPIRED").map((n) => theirTerms(n).code).filter(Boolean);
  return { allowed: true, rows, onlyInShopify };
}
