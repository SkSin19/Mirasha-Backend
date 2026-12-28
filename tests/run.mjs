// Runs the backend test suites side by side:  npm test   (about a minute)
//   shopify.mjs  products, stock, collections, coupons, checkout, orders and webhooks, against a stand-in Shopify
//   site.mjs     accounts, orders, reviews, admin, the assistant, against a stand-in AI
//   whatsapp.mjs the WhatsApp bot and the notices to search engines, against stand-ins for both
//   security.mjs attacks: becoming an admin, guessing, flooding, odd input, the live server's own rules
// They work on a copy of src/ in tests/.tmp with its own empty data, and never read .env, so the
// real database, the real shop and backend/.data are out of reach. Ports used: 4197-4199, 4293-4299.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildClientSchema, getIntrospectionQuery, printSchema } from "graphql";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = join(here, ".tmp");
const work = join(tmp, "work");
mkdirSync(work, { recursive: true });

// Shopify's public list of everything its API accepts; our requests are checked against it. Downloaded once.
async function schema(file, url) {
  if (existsSync(join(work, file))) return;
  console.log(`Downloading ${file} from shopify.dev (first run only)`);
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: getIntrospectionQuery() }), signal: AbortSignal.timeout(50000) });
  const { data } = await res.json();
  writeFileSync(join(work, file), printSchema(buildClientSchema(data)));
}
await Promise.all([
  schema("schema.graphql", "https://shopify.dev/admin-graphql-direct-proxy/2026-10"),
  schema("storefront.graphql", "https://shopify.dev/storefront-graphql-direct-proxy/2026-10"),
]);

for (const name of ["api", "api2", "api3", "api4"]) {
  rmSync(join(tmp, name), { recursive: true, force: true });
  cpSync(join(here, "../src"), join(tmp, name, "src"), { recursive: true });
  cpSync(join(here, "../package.json"), join(tmp, name, "package.json"));
}
// a shorter pause between two SMS codes, only in the copy
const otp = join(tmp, "api/src/otp.js");
writeFileSync(otp, readFileSync(otp, "utf8").replace("RESEND_SEC = 45", "RESEND_SEC = 3"));

function suite(name) {
  return new Promise((done) => {
    let out = "";
    const run = spawn(process.execPath, [join(here, name)], { cwd: work });
    const timer = setTimeout(() => run.kill(), 180_000);
    run.stdout.on("data", (d) => (out += d));
    run.stderr.on("data", (d) => (out += d));
    run.on("close", () => {
      clearTimeout(timer);
      const lines = out.split(/\r?\n/);
      const passed = lines.filter((l) => l.startsWith("PASS")).length;
      const finished = lines.includes("ALL PASSED");
      console.log(`\n${name}: ${passed} passed${finished ? "" : ", NOT all passed:"}`);
      if (!finished) console.log(lines.filter((l) => l && !l.startsWith("PASS")).map((l) => l.slice(0, 1200)).join("\n"));
      done(finished);
    });
  });
}
const results = await Promise.all([suite("shopify.mjs"), suite("site.mjs"), suite("whatsapp.mjs"), suite("security.mjs")]);
process.exit(results.every(Boolean) ? 0 : 1);
