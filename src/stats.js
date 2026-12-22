// The shop's numbers, for the admin dashboard and for admins asking the assistant.
import { collection } from "./store/index.js";

export const REVENUE_STATUSES = new Set(["paid", "processing", "shipped", "delivered"]);

export async function shopStats() {
  const [orders, users, products] = await Promise.all([collection("orders").find({}), collection("users").find({}), collection("products").find({})]);
  const paid = orders.filter((o) => REVENUE_STATUSES.has(o.status));
  const days = [...Array(14)].map((_, i) => {
    const d = new Date(Date.now() - (13 - i) * 86400000).toISOString().slice(0, 10);
    const dayOrders = paid.filter((o) => o.createdAt.slice(0, 10) === d);
    return { date: d, revenue: dayOrders.reduce((s, o) => s + o.total, 0), orders: dayOrders.length };
  });
  const sold = new Map();
  for (const o of paid) for (const l of o.items) sold.set(l.name, (sold.get(l.name) ?? 0) + l.quantity);
  return {
    revenue: paid.reduce((s, o) => s + o.total, 0),
    orders: orders.length,
    openRequests: orders.reduce((s, o) => s + (o.requests ?? []).filter((r) => r.status === "open").length, 0),
    pendingOrders: orders.filter((o) => ["pending_payment", "paid", "processing"].includes(o.status)).length,
    customers: users.length,
    averageOrder: paid.length ? Math.round(paid.reduce((s, o) => s + o.total, 0) / paid.length) : 0,
    lowStock: products
      .flatMap((p) => p.variants.map((v) => ({ slug: p.slug, name: p.name, label: v.label, stock: v.stock })))
      .filter((v) => v.stock < 20)
      .sort((a, b) => a.stock - b.stock),
    topProducts: [...sold.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, quantity]) => ({ name, quantity })),
    daily: days,
    recentOrders: orders.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 6),
  };
}
