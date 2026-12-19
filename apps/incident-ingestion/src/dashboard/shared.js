class DashboardError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export function invalid() { throw new DashboardError(400, "Invalid dashboard request"); }
export function missing() { throw new DashboardError(404, "Record not found"); }

export function dashboardError(error, _req, res, _next) {
  if (error instanceof DashboardError) return res.status(error.status).json({ error: error.message });
  if (error instanceof URIError) return res.status(400).json({ error: "Invalid dashboard request" });
  res.status(500).json({ error: "Dashboard data unavailable" });
}

export function query(req, allowed = []) {
  const values = req.query;
  for (const [key, value] of Object.entries(values)) {
    if (!allowed.includes(key) || typeof value !== "string" || !value.trim() ||
        value.length > 100 || /[\x00-\x1f\x7f]/.test(value)) invalid();
  }
  return values;
}

export function page(req, allowed = []) {
  const values = query(req, ["page", "limit", ...allowed]);
  function positive(value, max) {
    if (!/^[1-9]\d*$/.test(value) || Number(value) > max) invalid();
    return Number(value);
  }
  const page = positive(values.page ?? "1", 10000);
  const limit = positive(values.limit ?? "20", 50);
  return { page, limit, take: limit, skip: (page - 1) * limit };
}

export function paged(items, total, { page, limit }) {
  return { items, total, page, limit };
}

export function isUuid(value) {
  return typeof value === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value);
}

export function uuid(value) {
  if (!isUuid(value)) invalid();
  return value;
}

// Only for short display fields after projection. Never pass arbitrary payloads,
// log lines, label sets or serialized configuration through a text filter.
export function safeText(value, max = 160) {
  if (typeof value !== "string") return "";
  const text = value.slice(0, max + 64);
  const withoutTimes = text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "");
  const address = /:\/\/|@|(?:\d{1,3}\.){3}\d{1,3}|(?:[a-f\d]{0,4}:){3}|[\w.-]+:\d{2,5}\b|[\w-]+\.(?:local|internal|com|net|org|io|tech|cloud)\b/i;
  const confidential = /password|passwd|secret|token|authorization|bearer|basic\s|api[ _-]?key|cookie|credential|private[ _-]?key|connection[ _-]?string|database[ _-]?url|[a-z\d_~-]{48,}|(?:sk-|AIza|AKIA|ghp_)[a-z\d_-]{12,}/i;
  if (address.test(withoutTimes) || confidential.test(text) ||
      /[{}\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]|(?:\d[ -]?){13,19}\b/.test(withoutTimes)) {
    return "[redacted]";
  }
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}
