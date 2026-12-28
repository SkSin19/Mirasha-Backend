import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import cookieParser from "cookie-parser";
import { connectDB } from "./config/db.js";
import { storeKind } from "./store/index.js";
import { addNewSettings, adoptCategoryText, seedIfEmpty } from "./store/seed.js";
import { attachUser, ensureAdminAccounts } from "./auth.js";
import productRoutes from "./routes/products.js";
import orderRoutes from "./routes/orders.js";
import accountRoutes from "./routes/account.js";
import authRoutes from "./routes/auth.js";
import contentRoutes from "./routes/content.js";
import adminRoutes from "./routes/admin.js";
import chatRoutes from "./routes/chat.js";
import newsletterRoutes from "./routes/newsletter.js";
import shopifyRoutes, { shopifyWebhook } from "./routes/shopify.js";
import { shopifyEnabled } from "./shopify.js";
import { verifyWebhook, whatsappEnabled, whatsappWebhook } from "./whatsapp.js";
import { renumberOrders } from "./orders.js";
import { startSync } from "./shopify-sync.js";
import { notFound, errorHandler } from "./middleware/error.js";

const app = express();
const PORT = process.env.PORT || 4000;

// The storefront proxies /api/* to this server, so trust one proxy hop for client IPs
// (used by the rate limiters).
app.set("trust proxy", 1);
// cross-origin resource policy relaxed so uploaded media can also be loaded straight from the API origin
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(cors({ origin: (process.env.CLIENT_ORIGIN || "http://localhost:3000").split(","), credentials: true }));
// Shopify signs the exact request bytes, so this one route reads the raw body (before express.json).
app.post("/api/shopify/webhooks", express.raw({ type: "*/*", limit: "2mb" }), (req, res, next) => shopifyWebhook(req, res).catch(next));
// the same for WhatsApp
app.get("/api/whatsapp/webhook", verifyWebhook);
app.post("/api/whatsapp/webhook", express.raw({ type: "*/*", limit: "3mb" }), (req, res, next) => whatsappWebhook(req, res).catch((err) => (res.headersSent ? console.error("[whatsapp]", err.message) : next(err))));
app.use(express.json({ limit: "200kb" }));
app.use(cookieParser());
app.use(morgan("dev"));
app.use(attachUser);

app.get("/api/health", (_req, res) => res.json({ ok: true, store: storeKind() }));
app.use("/api", productRoutes);
app.use("/api", orderRoutes);
app.use("/api", shopifyRoutes);
app.use("/api", authRoutes);
app.use("/api", accountRoutes);
app.use("/api", contentRoutes);
app.use("/api", chatRoutes);
app.use("/api", newsletterRoutes);
app.use("/api", adminRoutes);

app.use(notFound);
app.use(errorHandler);

await connectDB();
await seedIfEmpty();
await addNewSettings();
await adoptCategoryText();
await ensureAdminAccounts();
await renumberOrders();
startSync();
const server = app.listen(PORT, () => console.log(`[api] listening on http://localhost:${PORT} (store: ${storeKind()}, checkout: ${shopifyEnabled() ? "shopify" : "internal"}, whatsapp: ${whatsappEnabled() ? "on" : "off"})`));
// Hosts and the website reuse open connections. Node's default closes them after 5 idle seconds,
// and a request sent at that very moment fails.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
