// Upserts the catalogue from src/data/products.js into the store (MongoDB if MONGODB_URI is set,
// otherwise backend/.data). Other content is seeded automatically on first start.
import { connectDB } from "../config/db.js";
import { seedIfEmpty, syncProducts } from "../store/seed.js";
import mongoose from "mongoose";

await connectDB();
await seedIfEmpty();
const { created, updated } = await syncProducts();
console.log(`Products synced - created ${created}, updated ${updated}.`);
await new Promise((r) => setTimeout(r, 200)); // let the file store flush
if (mongoose.connection.readyState === 1) await mongoose.disconnect();
