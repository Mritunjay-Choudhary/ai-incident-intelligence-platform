import {
  collectionError,
  collectorBaseUrl,
  fetchCollectorJson,
  positiveInteger,
  serializeWindow,
} from "./contextCollector.js";

const SERVICE = "payment-service";
const NS_PER_MS = 1_000_000n;
const MAX_LOKI_NS = 9_223_372_036_854_775_807n;
const SEVERITIES = new Map([
  ["trace", "TRACE"], ["debug", "DEBUG"], ["info", "INFO"],
  ["warn", "WARN"], ["warning", "WARN"], ["error", "ERROR"],
  ["fatal", "FATAL"], ["critical", "CRITICAL"],
]);
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"]);
const ROUTES = new Set([
  "/metrics", "/health", "/ready", "/api/dev/readiness", "/api/faults",
  "/api/faults/error", "/api/faults/latency", "/api/payments",
  "/api/payments/test-error", "unmatched",
]);

export function getLokiConfig(env = process.env) {
  return {
    baseUrl: collectorBaseUrl(env, "LOKI_URL", "http://loki:3100"),
    timeoutMs: positiveInteger(env, "LOKI_TIMEOUT_MS", 5_000, 60_000),
    maxResponseBytes: positiveInteger(env, "LOKI_MAX_RESPONSE_BYTES", 2_000_000, 10_000_000),
    errorLimit: positiveInteger(env, "LOKI_ERROR_LIMIT", 200, 1_000),
    recentLimit: positiveInteger(env, "LOKI_RECENT_LIMIT", 300, 1_000),
  };
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function windowBounds(window) {
  if (!(window?.start instanceof Date) || !(window?.end instanceof Date)) return null;
  const startMs = window.start.getTime();
  const endMs = window.end.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || startMs >= endMs) return null;
  const start = BigInt(startMs) * NS_PER_MS;
  const end = BigInt(endMs) * NS_PER_MS;
  return end <= MAX_LOKI_NS ? { start, end } : null;
}

function redactMessage(message) {
  if (message.length > 4_000) return "Oversized structured log message omitted";
  return message
    .replace(/(["']?\b(?:authorization|proxy-authorization|cookie|set-cookie|headers)\b["']?\s*[:=]\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(/(["']?\b(?:password|passwd|pwd|(?:[\w-]*[_-])?token|jwt|(?:[\w-]*[_-])?secret|api[_-]?key|access[_-]?key|credentials?|card(?:[_-]?number)?|pan|cvv|cvc)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "[REDACTED_AUTH]")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[REDACTED_URL]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .replace(/\b(?:\d[ -]?){13,19}\b/g, "[REDACTED_PAYMENT_NUMBER]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .slice(0, 500);
}

function correlationId(value, length) {
  return typeof value === "string" && value.length === length &&
    /^[0-9a-f]+$/i.test(value) && !/^0+$/.test(value) ? value.toLowerCase() : null;
}

function parseLine(line) {
  try {
    const fields = JSON.parse(line);
    if (isObject(fields) && typeof fields.message === "string" && fields.message.trim()) return fields;
  } catch {
    // An unstructured application line is still a valid Loki entry.
  }
  return null;
}

function normalizeEntry(row, stream, bounds) {
  if (!Array.isArray(row) || row.length < 2 || row.length > 3 ||
      typeof row[0] !== "string" || !/^\d{1,19}$/.test(row[0]) ||
      typeof row[1] !== "string") return null;
  const ns = BigInt(row[0]);
  if (ns < bounds.start || ns >= bounds.end) return null;
  const timestamp = new Date(Number(ns / NS_PER_MS)).toISOString()
    .replace("Z", (ns % NS_PER_MS).toString().padStart(6, "0") + "Z");
  const fields = parseLine(row[1]);
  const requestId = fields?.requestId;
  return {
    timestamp,
    timestampNs: ns.toString(),
    severity: typeof fields?.level === "string" ? (SEVERITIES.get(fields.level.toLowerCase()) ?? "UNKNOWN") : "UNKNOWN",
    message: fields ? redactMessage(fields.message) : "Unstructured log message omitted",
    format: fields ? "json" : "unstructured",
    requestId: typeof requestId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(requestId) ? requestId : null,
    traceId: correlationId(fields?.trace_id, 32),
    spanId: correlationId(fields?.span_id, 16),
    method: METHODS.has(fields?.method) ? fields.method : null,
    route: ROUTES.has(fields?.route) ? fields.route : null,
    statusCode: Number.isInteger(fields?.statusCode) && fields.statusCode >= 100 && fields.statusCode <= 599
      ? fields.statusCode : null,
    durationMs: Number.isFinite(fields?.durationMs) && fields.durationMs >= 0 ? fields.durationMs : null,
    labels: {
      service: SERVICE,
      container: typeof stream.container === "string" && /^[\w][\w.-]{0,127}$/.test(stream.container) ? stream.container : null,
      stream: stream.stream === "stdout" || stream.stream === "stderr" ? stream.stream : null,
    },
  };
}

function entryKey(entry) {
  return JSON.stringify([
    entry.timestamp, entry.labels.container, entry.labels.stream,
    entry.format, entry.severity, entry.message, entry.requestId, entry.traceId, entry.spanId,
    entry.method, entry.route, entry.statusCode, entry.durationMs,
  ]);
}

function indexedEntries(entries) {
  return new Map(entries.map((entry) => [entryKey(entry), entry]));
}

function sortedEntries(entries) {
  return [...entries].sort(([leftKey, left], [rightKey, right]) => {
    if (left.timestamp !== right.timestamp) return left.timestamp > right.timestamp ? -1 : 1;
    return leftKey < rightKey ? -1 : Number(leftKey > rightKey);
  }).map(([, entry]) => entry);
}

function queryResult({ name, limit }, error = null) {
  return { name, limit, returnedCount: 0, malformedCount: 0, truncated: false, entries: [], error };
}

function normalizeResponse(query, body, bounds) {
  if (body?.status !== "success" || body.data?.resultType !== "streams" || !Array.isArray(body.data.result)) {
    return queryResult(query, collectionError("malformed_loki_response", "Loki returned an invalid streams response"));
  }

  const result = queryResult(query);
  const entries = [];
  let inspectedCount = 0;
  for (const item of body.data.result) {
    if (!isObject(item?.stream) || item.stream.service !== SERVICE || !Array.isArray(item.values)) {
      result.malformedCount += 1;
      continue;
    }
    result.returnedCount += item.values.length;
    for (const row of item.values.slice(0, query.limit - inspectedCount)) {
      inspectedCount += 1;
      const entry = normalizeEntry(row, item.stream, bounds);
      if (entry) entries.push(entry);
      else result.malformedCount += 1;
    }
  }

  result.entries = sortedEntries(indexedEntries(entries));
  result.truncated = result.returnedCount >= query.limit;
  if (result.malformedCount) {
    result.error = collectionError("malformed_loki_entries", "Loki returned invalid or out-of-scope stream entries");
  }
  return result;
}

async function collectQuery(query, bounds, config, fetchImpl) {
  const url = new URL(config.baseUrl + "/loki/api/v1/query_range");
  url.search = new URLSearchParams({
    query: query.logQL,
    start: bounds.start.toString(),
    end: bounds.end.toString(),
    direction: "backward",
    limit: String(query.limit),
  });
  const { body, error } = await fetchCollectorJson(url, { ...config, fetchImpl });
  return error ? queryResult(query, error) : normalizeResponse(query, body, bounds);
}

function summarize(window, units) {
  const combined = new Map();
  const errors = [];
  const queries = units.map(({ entries, ...query }) => {
    if (query.error) errors.push({ query: query.name, ...query.error });
    for (const entry of entries) {
      const key = entryKey(entry);
      if (combined.has(key)) combined.get(key).queryNames.push(query.name);
      else combined.set(key, { ...entry, queryNames: [query.name] });
    }
    const unstructuredCount = entries.filter((entry) => entry.format === "unstructured").length;
    return {
      ...query,
      entryCount: entries.length,
      unstructuredCount,
      complete: !query.error && !query.truncated && unstructuredCount === 0,
    };
  });
  const entries = sortedEntries(combined);
  const partial = units.some((query) => !query.error || query.entries.length > 0);
  return {
    status: entries.length ? "SUCCESS" : errors.length ? "FAILED" : "EMPTY",
    data: {
      source: "loki",
      window,
      entries,
      queries,
      truncated: queries.some((query) => query.truncated),
      complete: queries.every((query) => query.complete),
    },
    error: errors.length ? {
      ...collectionError("query_failures", "One or more Loki queries failed", errors.some((error) => error.retryable), partial),
      errors,
    } : null,
  };
}

function queryUnits(data, window) {
  if (data?.source !== "loki" || data.window?.start !== window.start || data.window?.end !== window.end ||
      !Array.isArray(data.queries) || !Array.isArray(data.entries)) return [];
  return data.queries.map((query) => ({
    ...query,
    entries: data.entries.filter(({ queryNames }) => queryNames.includes(query.name))
      .map(({ queryNames, ...entry }) => entry),
  }));
}

function mergeQuery(previous, incoming) {
  if (!previous || !incoming) return previous ?? incoming;
  if (!previous.error) {
    // A duplicate can supply evidence where the first successful query was empty.
    return previous.entries.length === 0 && !incoming.error && incoming.entries.length > 0 ? incoming : previous;
  }
  if (incoming.error && !incoming.entries.length && previous.entries.length) return previous;
  const entries = indexedEntries(previous.entries);
  let truncated = previous.truncated || incoming.truncated;
  for (const [key, entry] of indexedEntries(incoming.entries)) {
    if (entries.has(key)) continue;
    if (entries.size < previous.limit) entries.set(key, entry);
    else truncated = true;
  }
  return {
    ...incoming,
    limit: previous.limit,
    entries: sortedEntries(entries),
    truncated,
  };
}

export function mergeLokiResults(previous, incoming) {
  const window = incoming?.data?.window;
  if (!window) {
    if (!previous?.data || !incoming?.error) return incoming ?? previous;
    const units = queryUnits(previous.data, previous.data.window);
    if (!units.length) return previous;
    return summarize(previous.data.window, units.map((query) => query.error?.retryable
      ? { ...query, error: incoming.error } : query));
  }
  const oldQueries = new Map(queryUnits(previous?.data, window).map((query) => [query.name, query]));
  const nextQueries = new Map(queryUnits(incoming.data, window).map((query) => [query.name, query]));
  if (!oldQueries.size || !nextQueries.size) return incoming;
  return summarize(window, ["errors", "recent"]
    .map((name) => mergeQuery(oldQueries.get(name), nextQueries.get(name)))
    .filter(Boolean));
}

export async function collectLokiLogs(incident, {
  window,
  fetchImpl = globalThis.fetch,
  env = process.env,
  previous,
} = {}) {
  const failed = (code, message) => ({ status: "FAILED", data: null, error: collectionError(code, message) });
  if (incident?.service !== SERVICE) return failed("unsupported_service", "Incident service is not configured for Loki collection");
  const bounds = windowBounds(window);
  if (!bounds) return failed("invalid_collection_window", "Loki collection window is invalid");
  if (typeof fetchImpl !== "function") return failed("fetch_unavailable", "Node fetch is unavailable");

  let config;
  try {
    config = getLokiConfig(env);
  } catch (error) {
    return failed("invalid_configuration", error.message);
  }

  const selector = '{service="payment-service"}';
  const queries = [
    {
      name: "errors",
      limit: config.errorLimit,
      logQL: selector + ' | json log_level="level", http_status="statusCode" | log_level=~"(?i)error|fatal|critical" or http_status=~"5[0-9]{2}" | __error__=""',
    },
    { name: "recent", limit: config.recentLimit, logQL: selector },
  ];
  const serialized = serializeWindow(window);
  const oldQueries = new Map(queryUnits(previous?.data, serialized).map((query) => [query.name, query]));
  return summarize(serialized, await Promise.all(queries.map(async (query) => {
    const old = oldQueries.get(query.name);
    if (old && !old.error?.retryable) return old;
    const incoming = await collectQuery(query, bounds, config, fetchImpl);
    return mergeQuery(old, incoming);
  })));
}
