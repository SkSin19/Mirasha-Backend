import mongoose from "mongoose";

let connected = false;

/** The real shop, not a developer's computer. */
export const isLive = () => process.env.NODE_ENV === "production" || Boolean(process.env.RENDER);

export async function connectDB() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.warn("[db] MONGODB_URI not set - using the local file store in backend/.data");
    return false;
  }
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    connected = true;
    console.log("[db] MongoDB connected");
  } catch (err) {
    // Live, the local files are the wrong place: first passwords would work again and new orders would be lost with
    // the next restart. Stopping makes the host try again, and keep the running version meanwhile.
    if (isLive()) throw err;
    console.error("[db] MongoDB connection failed - falling back to the local file store:", err.message);
  }
  return connected;
}

// Stays true when the connection drops for a moment: requests then fail and are repeated, instead of
// silently reading and writing the local files.
export const isDBConnected = () => connected;
