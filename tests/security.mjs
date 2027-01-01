// Attacks on the API: each check here is a hole that was closed once and must stay closed.
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = 4293;
const DIR = join(dirname(fileURLToPath(import.meta.url)), ".tmp/api4");
const SECRET = "secret-panel-path";
const BASE = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT, MONGODB_URI: "", JWT_SECRET: "test-secret-test-secret-test-secret-1", ADMIN_PATH: SECRET,
  ADMIN_ACCOUNTS: "a@test.test:Testpass123,lazy@test.test:change-me-1", ADMIN_EMAILS: "boss@test.test", PUBLIC_SITE_URL: "http://localhost:1", ANTHROPIC_API_KEY: "",
};
let failed = 0;
const ok = (title, good, seen = "") => {
  console.log(good ? "PASS" : "FAIL", title, good ? "" : JSON.stringify(seen)?.slice(0, 600));
  if (!good) failed++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let api;
let out = "";
async function start(extra = {}) {
  out = "";
  api = spawn(process.execPath, ["src/server.js"], { cwd: DIR, env: { ...BASE, ...extra } });
  api.stdout.on("data", (d) => (out += d));
  api.stderr.on("data", (d) => (out += d));
  for (let i = 0; i < 300 && !out.includes("listening") && api.exitCode === null; i++) await wait(100);
}
async function stop() {
  await wait(150); // the file store writes a moment later
  const gone = new Promise((r) => api.once("exit", r));
  api.kill();
  await gone;
}

const jar = {};
let n = 0;
/** One request; every one comes from another address unless `headers` says otherwise. */
async function call(who, method, path, body, headers = {}) {
  const res = await fetch(`http://localhost:${PORT}/api${path}`, {
    method,
    headers: { "X-Forwarded-For": `10.1.${(n >> 8) & 255}.${n++ & 255}`, ...(body !== undefined && { "Content-Type": "application/json" }), ...(jar[who] && { cookie: Object.entries(jar[who]).map((c) => c.join("=")).join("; ") }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const cookies = res.headers.getSetCookie();
  if (cookies.length && who) jar[who] = { ...jar[who], ...Object.fromEntries(cookies.map((c) => c.split(";")[0].split(/=(.*)/s).slice(0, 2))) };
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers, cookies };
}
const many = (count, job) => Promise.all([...Array(count)].map((_, i) => job(i)));
const count = (list, status) => list.filter((r) => r.status === status).length;

rmSync(join(DIR, ".data"), { recursive: true, force: true });
await start();

// ---------- becoming an admin ----------
const register = (who, email, phone) => call(who, "POST", "/auth/register", { name: `${who} Test`, email, phone, password: "Monsoon-77x" });
let r = await register("boss", "Boss@Test.test ", "9811100001");
ok("nobody can register with an admin's email", r.status === 409 && r.body.code === "email_exists" && !jar.boss, r);
r = await call("", "POST", "/auth/login", { email: "lazy@test.test", password: "change-me-1" });
ok("the example password never makes an admin account", r.status === 401 && r.body.code === "no_account", r.body);
r = await register("eve", "eve@test.test", "9811100002");
ok("normal registration works", r.status === 201 && r.body.isAdmin === false && !r.body.adminPath, r.body);
r = await call("eve", "PUT", "/auth/me", { role: "admin", email: "boss@test.test", isAdmin: true, phoneVerified: true, sessionVersion: 9 });
ok("nobody can make themselves an admin", r.status === 200 && r.body.user.email === "eve@test.test" && !r.body.user.role && !r.body.user.phoneVerified, r.body);

// ---------- guessing passwords ----------
const login = (who, email, password, headers) => call(who, "POST", "/auth/login", { email, password }, headers);
await login("admin", "a@test.test", "Testpass123");
ok("admin signed in", (await call("admin", "GET", "/admin/stats")).status === 200);
const guesses = await many(30, (i) => login("", "a@test.test", `Guess-${i}-${i}`));
ok("wrong passwords for one account are limited, whatever address they come from", count(guesses, 401) === 20 && count(guesses, 429) === 10, guesses.map((g) => g.status));
ok("a stranger is now refused even with the right one", (await login("", "a@test.test", "Testpass123")).status === 429);
delete jar.admin.mirasha_session;
ok("the owner still gets in with their own browser", (await login("admin", "a@test.test", "Testpass123")).status === 200);
ok("other accounts aren't affected", (await login("", "eve@test.test", "Monsoon-77x")).status === 200);
const device = { cookie: `mirasha_session=${jar.admin.mirasha_device}` };
ok("the browser's own cookie is not a session", (await call("", "GET", "/auth/me", undefined, device)).body.user === null);
const inside = [];
for (let i = 0; i < 12; i++) inside.push(await call("eve", "PUT", "/auth/me", { currentPassword: `Guess-${i}`, newPassword: "Another-one1" }));
ok("an open session can't be used to guess its password", count(inside, 400) === 8 && count(inside, 429) === 4, inside.map((g) => g.status));
ok("other changes to the account still work", (await call("eve", "PUT", "/auth/me", { name: "Eve Two" })).status === 200);

// ---------- who is asking ----------
const signed = (ip, at = Date.now(), secret = SECRET) => ({ "X-Mirasha-Client": `${ip} ${at} ${createHmac("sha256", secret).update(`client:${ip}:${at}`).digest("hex")}`, "X-Forwarded-For": "10.9.9.9" });
const left = async (headers) => Number((await call("", "POST", "/newsletter", { email: "no" }, headers)).headers.get("ratelimit-remaining"));
const first = [await left(signed("203.0.113.1")), await left(signed("203.0.113.1")), await left(signed("203.0.113.2"))];
ok("visitors of the website are counted one by one", first.join() === "7,6,7", first);
const forged = [await left(signed("203.0.113.3", Date.now(), "wrong")), await left(signed("203.0.113.4", Date.now(), "wrong")), await left(signed("203.0.113.5", Date.now() - 3600e3))];
ok("a made-up or old signature doesn't count", forged.join() === "7,6,5", forged);
const cf = [await left({ "CF-Connecting-IP": "203.0.113.6", "X-Forwarded-For": "10.9.9.8" }), await left({ "CF-Connecting-IP": "203.0.113.7", "X-Forwarded-For": "10.9.9.8" })];
ok("Cloudflare's header counts only behind Cloudflare", cf.join() === "7,6", cf);

// ---------- orders ----------
const p = (await call("", "GET", "/products")).body.products.find((x) => x.variants[0].stock >= 5);
const line = { slug: p.slug, sku: p.variants[0].sku, quantity: 1 };
const address = { line1: "1 Test Street", city: "Pune", state: "Maharashtra", pincode: "411001" };
const order = (body = {}) => call("eve", "POST", "/orders", { items: [line], customer: { name: "Eve", phone: "9811100002" }, shippingAddress: address, ...body });
ok("many lines of one size can't get around the limits", (await call("", "POST", "/cart/quote", { items: Array(30).fill({ ...line, quantity: 1 }) })).status === 400);
ok("nor can thousands of lines", (await call("", "POST", "/cart/quote", { items: Array(3000).fill(line) })).status === 400);
ok("negative and broken quantities refused", (await many(4, (i) => call("", "POST", "/cart/quote", { items: [{ ...line, quantity: [-1, 0, "x", 1e9][i] }] }))).every((x) => x.status === 400));
ok("an address made of objects is refused", (await order({ shippingAddress: { line1: { a: 1 }, city: ["x"], pincode: { b: 2 } } })).status === 400);
r = await order({ shippingAddress: { ...address, evil: "x".repeat(5000) }, customer: { name: "E".repeat(900), phone: "9811100002" }, total: 1, status: "paid", userId: "someone" });
ok("only known fields are kept, prices and status are ours", r.status === 201 && !r.body.order.shippingAddress.evil && r.body.order.customer.name.length === 80 && r.body.order.status === "pending_payment" && r.body.order.total > 1, r.body);
const burst = await many(30, () => order());
ok("nobody can flood the shop with orders", count(burst, 429) >= 15, burst.map((x) => x.status));
const eves = (await call("eve", "GET", "/account/orders")).body.orders[0]._id;
await register("mal", "mal@test.test", "9811100003");
ok("someone else's order stays closed", (await call("mal", "GET", `/account/orders/${eves}`)).status === 404 && (await call("mal", "POST", `/account/orders/${eves}/requests`, { type: "help", message: "x" })).status === 404);

// ---------- odd questions ----------
const odd = await Promise.all(["q=a&q=b", "sort=__proto__", "sort=constructor", "category=a&category=b", "limit=-1", "limit=x", `q=${"a ".repeat(4000)}`].map((q) => call("", "GET", `/products?${q}`)));
ok("odd filters never break the product list", odd.every((x) => x.status === 200), odd.map((x) => x.status));
ok("database operators are only text", (await many(3, (i) => call("", "POST", ["/auth/login", "/newsletter", "/auth/register"][i], { email: { $gt: "" }, password: { $gt: "" }, name: { $gt: "" } }))).every((x) => x.status === 400));
r = await call("", "GET", "/health", undefined, { Origin: "https://evil.test" });
ok("other websites can't read answers", !r.headers.get("access-control-allow-origin"));

let t = Date.now();
r = await login("", `a@${".".repeat(150_000)}@`, "x");
ok("a very long email can't keep the server busy", r.status < 500 && Date.now() - t < 2000, [r.status, Date.now() - t]);
ok("nested and forbidden input is refused", (await many(4, (i) => call("", "POST", "/cart/quote", [JSON.parse("[".repeat(500) + "]".repeat(500)), JSON.parse('{"__proto__":{"x":1}}'), { items: [{ constructor: 1 }] }, { $where: "1" }][i]))).every((x) => x.status === 400));
const elsewhere = { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.test" };
ok("another website can't send changes", (await call("eve", "PUT", "/auth/me", { name: "Hacked" }, elsewhere)).status === 403 && (await call("eve", "PUT", "/auth/me", { name: "Eve Two" }, { "Sec-Fetch-Site": "same-origin" })).status === 200);
r = await call("eve", "PUT", "/auth/me", { name: "<b>E\u202Eve</b> \u0000Rao", addresses: [{ ...address, line1: "1 <i>\u0007 Street" }] });
ok("names lose code signs, text loses hidden characters", r.body.user.name === "bEve/b Rao" && r.body.user.addresses[0].line1 === "1 <i> Street", r.body);
ok("easy passwords refused", (await many(3, (i) => call("", "POST", "/auth/register", { name: "Zoe", email: "zoe@test.test", phone: "9811100004", password: ["Password123", "aaaaaaaaaa", "zoe@test.test"][i] }))).every((x) => x.status === 400));
ok("invalid emails refused", (await many(5, (i) => call("", "POST", "/newsletter", { email: ["a@b", "a b@c.co", "a@-x.co", `${"a".repeat(70)}@x.co`, "<a>@x.co"][i] }))).every((x) => x.status === 400));

// ---------- what admins may save ----------
const save = (path, body) => call("admin", "POST", `/admin/${path}`, body);
const good = { slug: "sec-test", name: "Sec test", category: p.category, variants: [{ sku: "SEC-1", label: "1", price: 10, mrp: 12, stock: 3 }] };
const refused = await Promise.all([
  save("offers", { title: "x", link: "javascript:alert(1)" }), save("offers", { title: "x", link: "//evil.test" }), save("videos", { kind: "mp4", url: "javascript:1" }), save("posts", { slug: "x", title: "x", cover: "data:text/html,x" }),
  save("products", { ...good, variants: [{ sku: "S", price: -5 }] }), save("products", { ...good, variants: [] }), save("products", { ...good, slug: "../x" }), save("coupons", { code: "BIG", type: "percent", value: 500 }), save("coupons", { code: "NEG", type: "flat", value: -5 }),
  call("admin", "PUT", "/admin/settings", { shippingFee: "free" }), call("admin", "PUT", "/admin/settings", { instagramUrl: "javascript:1" }), call("admin", "PUT", "/admin/page-content", { changes: { "home.x": { a: 1 } } }), call("admin", "PUT", "/admin/page-content", { changes: { [`category.${p.category}.name`]: " " } }),
]);
ok("dangerous links, negative prices and wrong types can't be saved", refused.every((x) => x.status === 400), refused.map((x) => x.status));
r = await save("products", { ...good, passwordHash: "x", evil: { a: 1 } });
ok("fields nobody knows are left out", r.status === 201 && !("evil" in r.body.item) && !("passwordHash" in r.body.item), r.body);
const upload = (type, bytes, name = "a.png") => fetch(`http://localhost:${PORT}/api/admin/uploads`, { method: "POST", headers: { "Content-Type": type, "X-Filename": name, cookie: `mirasha_session=${jar.admin.mirasha_session}` }, body: bytes }).then((x) => x.status);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
ok("a file must be what it says", (await upload("image/png", Buffer.from("<html><script>alert(1)</script>"))) === 415 && (await upload("image/svg+xml", png)) === 415 && (await upload("image/png", png, "%E0%A4%A")) === 201);

// ---------- the same request many times at the very same moment ----------
const twins = await many(6, (i) => call("", "POST", "/auth/register", { name: "Twin", email: "twin@test.test", phone: "9811100020", password: "Monsoon-77x" }));
ok("one email never gets two accounts", count(twins, 201) === 1 && count(twins, 409) === 5, twins.map((x) => x.status));
await register("rush", "rush@test.test", "9811100021");
const rushOrder = () => call("rush", "POST", "/orders", { items: [line], customer: { name: "Rush", phone: "9811100021" }, shippingAddress: address });
const numbers = (await many(6, rushOrder)).map((x) => x.body.order?.orderNumber);
ok("two orders never get the same number", new Set(numbers).size === 6, numbers);
const rushId = (await call("rush", "GET", "/account/orders")).body.orders[0]._id;
await call("admin", "PATCH", `/admin/orders/${rushId}`, { status: "delivered" });
await many(6, () => call("rush", "POST", "/account/reviews", { slug: p.slug, rating: 1, title: "x", text: "y" }));
ok("one customer never gets several reviews of a product", (await call("", "GET", `/products/${p.slug}/reviews`)).body.reviews.length === 1);
const asks = await many(6, () => call("rush", "POST", `/account/orders/${rushId}/requests`, { type: "help", message: "x" }));
ok("one open request of a kind per order", count(asks, 201) === 1, asks.map((x) => x.status));

// ---------- sessions and stored answers ----------
await login("rush", "rush@test.test", "Monsoon-77x");
const stolen = { cookie: `mirasha_session=${jar.rush.mirasha_session}` };
ok("the copied cookie works while signed in", (await call("", "GET", "/auth/me", undefined, stolen)).body.user?.email === "rush@test.test");
await call("rush", "POST", "/auth/logout", {});
ok("the account answer has no internal fields", !/passwordHash|sessionVersion/.test(JSON.stringify((await call("admin", "GET", "/admin/users")).body)));
ok("after signing out, a copy of the cookie is worthless", (await call("", "GET", "/auth/me", undefined, stolen)).body.user === null);
r = await call("admin", "GET", "/admin/users");
ok("personal answers are never kept by browsers or hosts", /private/.test(r.headers.get("cache-control")) && /no-store/.test(r.headers.get("cache-control")), r.headers.get("cache-control"));

// ---------- limits ----------
const flood = async (headers) => count(await many(650, () => call("", "GET", "/categories", undefined, headers)), 429);
ok("one visitor can't flood the shop", (await flood({ "X-Forwarded-For": "10.7.7.7" })) === 50);
ok("the website building its pages isn't limited", (await flood({ "X-Forwarded-For": "10.7.7.8", "X-Mirasha-Site": createHmac("sha256", SECRET).update("website").digest("hex") })) === 0);
const codes = await many(45, (i) => call("eve", "POST", "/cart/quote", { items: [line], couponCode: `GUESS${i}` }));
ok("secret coupons can't be found by trying", count(codes, 429) === 5, codes.map((x) => x.status));

// ---------- codes by SMS ----------
await stop();
await start({ OTP_TEST: "true" });
const send = (phone, purpose = "register") => call("", "POST", "/auth/otp/send", { phone, purpose });
ok("asking for many codes at once sends one", count(await many(5, () => send("9811100010")), 200) === 1);
await wait(100);
const code = /TEST code for 9811100010: (\d{6})/.exec(out)?.[1];
const wrong = await many(12, (i) => call("", "POST", "/auth/otp/verify", { phone: "9811100010", purpose: "register", code: String((Number(code) + 1 + i) % 1e6).padStart(6, "0") }));
ok("guesses sent all at once are counted too", count(wrong, 400) === 5 && count(wrong, 429) === 7, wrong.map((w) => w.status));
ok("the code is dead after that", (await call("", "POST", "/auth/otp/verify", { phone: "9811100010", purpose: "register", code })).status === 429);

// ---------- with an online shop ----------
await stop();
await start({ SHOPIFY_STORE_DOMAIN: "http://localhost:1", SHOPIFY_STOREFRONT_TOKEN: "t" });
await login("eve", "eve@test.test", "Monsoon-77x");
ok("with online payment, no order without the payment page", (await order()).status === 409);

// ---------- the live server ----------
await stop();
await start({ RENDER: "true", OTP_TEST: "true" });
r = await login("", "eve@test.test", "Monsoon-77x");
ok("live cookies: only over https, never for scripts", r.cookies.length === 2 && r.cookies.every((c) => /; Secure/i.test(c) && /; HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)), r.cookies.map((c) => c.replace(/=[^;]+/, "=...")));
ok("test codes can't be switched on live", (await call("", "GET", "/auth/config")).body.otp === false);
const direct = [await left({ "CF-Connecting-IP": "203.0.113.6", "X-Forwarded-For": "10.9.9.8" }), await left({ "CF-Connecting-IP": "203.0.113.7", "X-Forwarded-For": "10.9.9.8" }), await left({ "CF-Connecting-IP": "203.0.113.7", "X-Forwarded-For": "1.1.1.1" })];
ok("direct callers are counted one by one, whatever they claim", direct.join() === "7,7,6", direct);
await stop();
await start({ RENDER: "true", MONGODB_URI: "mongodb://127.0.0.1:1/x" });
ok("live without its database: it stops, and doesn't open the local files", api.exitCode !== null && api.exitCode !== 0 && !out.includes("listening"), [api.exitCode, out.slice(-300)]);
await start({ RENDER: "true", JWT_SECRET: "" });
ok("live without a secret: it stops", api.exitCode !== null && api.exitCode !== 0, out.slice(-200));

if (api.exitCode === null) api.kill();
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(0);
