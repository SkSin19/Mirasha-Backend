export function notFound(_req, res) {
  res.status(404).json({ error: "Not found" });
}

// Express 5 forwards rejected async handlers here automatically.
export function errorHandler(err, _req, res, _next) {
  const status = err.status ?? 500;
  // errors we raised ourselves carry a status and a message meant for the shopper
  const known = Boolean(err.status);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: known || status < 500 ? err.message : "Internal server error", ...(typeof err.code === "string" && known && { code: err.code }) });
}
