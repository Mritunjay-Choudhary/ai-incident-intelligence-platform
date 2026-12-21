import { createServer } from "node:http";
import { incidentStatus, listFilters, listOrders, listSorts, severitySet } from "./database.js";

const prefix = "/api/v1/dashboard";
const detailPath = /^\/incidents\/([^/]+)(?:\/(alerts|timeline|demo-evidence))?$/;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const knownRoutes = new Map([
  ["/overview", { read: "overview" }],
  ["/incidents", { read: "incidents", paged: true, filters: listFilters }],
  ["detail", { read: "incident" }],
  ["alerts", { read: "alerts", paged: true }],
  ["timeline", { read: "timeline", paged: true }],
  ["demo-evidence", { read: "evidence" }],
]);

function parameters(raw, route) {
  try {
    // Reject malformed escapes before the query decoder can replace them.
    decodeURIComponent(raw);
  } catch {
    return null;
  }
  const search = new URLSearchParams(raw);
  const values = Object.create(null);
  const allowed = route.paged ? ["page", "limit", ...(route.filters ?? [])] : [];
  for (const [name, value] of search) {
    if (!allowed.includes(name) || name in values || !value.trim() || value.length > 80 ||
        /[\u0000-\u001f\u007f]/u.test(value)) return null;
    values[name] = value;
  }
  const { page = "1", limit = "20", status, severity, service, sort, order } = values;
  if (!/^[1-9]\d?$/.test(page) || Number(page) > 25 ||
      !/^[1-9]\d?$/.test(limit) || Number(limit) > 20 || service?.length > 64 ||
      (status && !incidentStatus.includes(status)) || (severity && !severitySet.includes(severity)) ||
      (sort && !listSorts.includes(sort)) || (order && !listOrders.includes(order))) return null;
  return { page: Number(page), limit: Number(limit), filters: values };
}

function json(response, status, payload) {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 32_768) {
    return json(response, 503, { error: "Demo data unavailable" });
  }
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(body);
}

export function createDemoServer(data, origin, { clock = Date.now, burst = 120, perMinute = 600 } = {}) {
  let allowance = burst;
  let lastRequest = clock();
  let inFlight = 0;

  const server = createServer({
    maxHeaderSize: 8192, requestTimeout: 8000, headersTimeout: 5000,
    keepAliveTimeout: 3000, connectionsCheckingInterval: 1000,
  }, async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Vary", "Origin");
    if (request.headers.origin !== undefined && request.headers.origin !== origin) {
      return json(response, 403, { error: "Origin denied" });
    }
    if (request.headers.origin === origin) response.setHeader("Access-Control-Allow-Origin", origin);

    if (request.url.length > 1024) return json(response, 414, { error: "URL too long" });
    if (request.headers["transfer-encoding"] !== undefined ||
        (request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0") ||
        request.headers.expect !== undefined) {
      response.setHeader("Connection", "close");
      return json(response, 413, { error: "Request body denied" });
    }
    if (request.headers.authorization !== undefined || request.headers.cookie !== undefined) {
      return json(response, 400, { error: "Credentials are not accepted" });
    }
    if (request.method === "GET" && request.url === "/health") return json(response, 200, { status: "healthy" });

    // A service-wide budget is independent of any caller-supplied forwarding headers.
    const now = clock();
    allowance = Math.min(burst, allowance + Math.max(0, now - lastRequest) * perMinute / 60_000);
    lastRequest = now;
    if (allowance < 1 || inFlight >= 12) {
      response.setHeader("Retry-After", "1");
      return json(response, 429, { error: "Demo busy. Try again shortly." });
    }
    allowance -= 1;

    const queryStart = request.url.indexOf("?");
    const path = queryStart === -1 ? request.url : request.url.slice(0, queryStart);
    const rawQuery = queryStart === -1 ? "" : request.url.slice(queryStart + 1);
    const relative = path.startsWith(prefix + "/") && path.slice(prefix.length);
    const detail = relative && detailPath.exec(relative);
    const route = knownRoutes.get(detail ? detail[2] ?? "detail" : relative);
    if (!route) return json(response, 404, { error: "Record not found" });
    if (request.method !== "GET") {
      response.setHeader("Allow", "GET");
      return json(response, 405, { error: "Method denied" });
    }
    const id = detail?.[1];
    const params = parameters(rawQuery, route);
    if (!params || (id !== undefined && !uuid.test(id))) return json(response, 400, { error: "Invalid demo request" });

    inFlight += 1;
    try {
      const args = [];
      if (id) args.push(id);
      if (route.paged) args.push({ page: params.page, limit: params.limit });
      if (route.filters) args.push(params.filters);
      const value = await data[route.read](...args);
      return value === undefined
        ? json(response, 404, { error: "Record not found" })
        : json(response, 200, value);
    } catch {
      return json(response, 503, { error: "Demo data unavailable" });
    } finally {
      inFlight -= 1;
    }
  });
  // Handle Expect without sending HTTP 100 Continue or accepting a body.
  server.on("checkContinue", (_req, res) => {
    res.writeHead(417, { Connection: "close" }).end();
  });
  server.maxConnections = 128;
  server.maxRequestsPerSocket = 100;
  return server;
}
