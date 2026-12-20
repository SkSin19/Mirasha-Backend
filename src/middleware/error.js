export function notFound(_req, res) {
  res.status(404).json({ error: "Not found" });
}

// Express 5 forwards rejected async handlers here automatically.
export function errorHandler(err, _req, res, _next) {
  const status = err.status ?? 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? "Internal server error" : err.message });
}
