import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import cookieParser from "cookie-parser";
import { connectDB } from "./config/db.js";
import { storeKind } from "./store/index.js";
import { addNewSettings, adoptCategoryText, seedIfEmpty } from "./store/seed.js";
import { attachUser, ensureAdminAccounts, secret } from "./auth.js";
import { clientIp } from "./client-ip.js";
import { generalLimit, webhookLimit } from "./limits.js";
import { cleanInput, ownPagesOnly } from "./validate.js";
import productRoutes from "./routes/products.js";
import orderRoutes from "./routes/orders.js";
import accountRoutes from "./routes/account.js";
import authRoutes from "./routes/auth.js";
import contentRoutes from "./routes/content.js";
import adminRoutes from "./routes/admin.js";
import chatRoutes from "./routes/chat.js";
import visitRoutes from "./routes/visits.js";
import newsletterRoutes from "./routes/newsletter.js";
import shopifyRoutes, { shopifyWebhook } from "./routes/shopify.js";
import { shopifyEnabled } from "./shopify.js";
import { verifyWebhook, whatsappEnabled, whatsappWebhook } from "./whatsapp.js";
import { renumberOrders } from "./orders.js";
import { saveVisits } from "./visits.js";
import { startSync } from "./shopify-sync.js";
import { startWhitePhotos } from "./white-photos.js";
import { notFound, errorHandler } from "./middleware/error.js";

secret(); // stops here when the live server has no JWT_SECRET, not at the first sign-in

const app = express();
const PORT = process.env.PORT || 4000;

app.set("trust proxy", 1);
app.use(clientIp);
// cross-origin resource policy relaxed so uploaded media can also be loaded straight from the API origin
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(cors({ origin: (process.env.CLIENT_ORIGIN || "http://localhost:3000").split(","), credentials: true }));
// Shopify signs the exact request bytes, so this one route reads the raw body (before express.json).
app.post("/api/shopify/webhooks", webhookLimit, express.raw({ type: "*/*", limit: "2mb" }), (req, res, next) => shopifyWebhook(req, res).catch(next));
// the same for WhatsApp
app.get("/api/whatsapp/webhook", webhookLimit, verifyWebhook);
app.post("/api/whatsapp/webhook", webhookLimit, express.raw({ type: "*/*", limit: "3mb" }), (req, res, next) => whatsappWebhook(req, res).catch((err) => (res.headersSent ? console.error("[whatsapp]", err.message) : next(err))));
app.use(generalLimit);
app.use(ownPagesOnly);
app.use(express.json({ limit: "200kb" }));
app.use(cleanInput);
app.use(cookieParser());
// names, addresses and orders must not stay in a browser's or host's memory; photos say otherwise themselves
app.use("/api", (_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});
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
app.use("/api", visitRoutes);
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
startWhitePhotos();
const server = app.listen(PORT, () => console.log(`[api] listening on http://localhost:${PORT} (store: ${storeKind()}, checkout: ${shopifyEnabled() ? "shopify" : "internal"}, whatsapp: ${whatsappEnabled() ? "on" : "off"})`));
// Hosts and the website reuse open connections. Node's default closes them after 5 idle seconds,
// and a request sent at that very moment fails.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
// The host stops the server for every update. What was counted in the last half minute is saved first.
process.once("SIGTERM", () => {
  setTimeout(() => process.exit(0), 5000).unref();
  server.close();
  saveVisits().finally(() => process.exit(0));
});
