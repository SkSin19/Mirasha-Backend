import mongoose from "mongoose";

let connected = false;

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
    console.error("[db] MongoDB connection failed - falling back to the local file store:", err.message);
  }
  return connected;
}

export const isDBConnected = () => connected && mongoose.connection.readyState === 1;
