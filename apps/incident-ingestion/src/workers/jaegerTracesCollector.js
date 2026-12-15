import {
  collectionError,
  collectorBaseUrl,
  fetchCollectorJson,
  positiveInteger,
  retryableHttpStatus,
  serializeWindow,
} from "./contextCollector.js";

const SUPPORTED_SERVICE = "payment-service";
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"]);
const SPAN_KINDS = new Set(["internal", "server", "client", "producer", "consumer", "unspecified"]);
const SAFE_TAGS = new Set([
  "app.request_id", "error", "otel.status_code", "span.kind", "http.route",
  "http.request.method", "http.method", "http.response.status_code", "http.status_code",
]);
const SIMULATOR_ROUTES = new Set([
  "/health", "/ready", "/api/dev/readiness", "/api/faults",
  "/api/faults/error", "/api/faults/latency", "/api/payments", "/api/payments/test-error",
]);
const MAX_REFERENCES = 16;

function getConfig(env) {
  return {
    baseUrl: collectorBaseUrl(env, "JAEGER_URL", "http://jaeger:16686"),
    timeoutMs: positiveInteger(env, "JAEGER_TIMEOUT_MS", 5_000, 60_000),
    maxResponseBytes: positiveInteger(env, "JAEGER_MAX_RESPONSE_BYTES", 2_000_000, 10_000_000),
    traceLimit: positiveInteger(env, "JAEGER_TRACE_LIMIT", 50, 200),
    maxSpansPerTrace: positiveInteger(env, "JAEGER_MAX_SPANS_PER_TRACE", 100, 500),
    maxSpans: positiveInteger(env, "JAEGER_MAX_SPANS", 2_000, 10_000),
  };
}

function failure(code, message) {
  return { status: "FAILED", data: null, error: collectionError(code, message) };
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hexId(value, width) {
  if (typeof value !== "string" || value.length > width || !/^[0-9a-f]+$/i.test(value) || /^0+$/.test(value)) {
    return null;
  }
  return value.toLowerCase().padStart(width, "0");
}

function safeName(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(value) ? value : null;
}

function safeOperation(value) {
  if (typeof value !== "string" || value.length > 160) return null;
  const parts = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE|(?:request handler|middleware|router) -) (\/\S+)$/.exec(value);
  if (parts) return SIMULATOR_ROUTES.has(parts[2]) ? value : parts[1];
  return safeName(value) ?? (/^(?:request handler|middleware|router) - [A-Za-z0-9_.-]{1,128}$/.test(value) ? value : null);
}

function spanAttributes(tags) {
  const tag = new Map();
  for (const entry of Array.isArray(tags) ? tags : []) {
    if (SAFE_TAGS.has(entry?.key) && !tag.has(entry.key)) tag.set(entry.key, entry.value);
  }
  const requestId = tag.get("app.request_id");
  const method = tag.get("http.request.method") ?? tag.get("http.method");
  const rawStatus = tag.get("http.response.status_code") ?? tag.get("http.status_code");
  const statusCode = typeof rawStatus === "string" && /^[1-5]\d\d$/.test(rawStatus) ? Number(rawStatus) : rawStatus;
  const route = tag.get("http.route");
  const spanKind = tag.get("span.kind");
  const attributes = {};
  if (HTTP_METHODS.has(method)) attributes.httpMethod = method;
  if (Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) attributes.httpStatusCode = statusCode;
  if (SIMULATOR_ROUTES.has(route)) attributes.httpRoute = route;
  if (SPAN_KINDS.has(spanKind)) attributes.spanKind = spanKind;
  return {
    requestId: typeof requestId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(requestId) ? requestId : null,
    error: [true, "true"].includes(tag.get("error")) ||
      ["ERROR", "STATUS_CODE_ERROR"].includes(tag.get("otel.status_code")) ||
      (attributes.httpStatusCode ?? 0) >= 500,
    attributes,
  };
}

function spanReferences(raw, spanId, traceId) {
  const references = new Map();
  let malformed = raw != null && !Array.isArray(raw);
  for (const reference of Array.isArray(raw) ? raw : []) {
    const refTraceId = hexId(reference?.traceID, 32);
    const refSpanId = hexId(reference?.spanID, 16);
    const type = reference?.refType;
    if (!refTraceId || !refSpanId || (refTraceId === traceId && refSpanId === spanId) ||
        (type !== "CHILD_OF" && type !== "FOLLOWS_FROM")) {
      malformed = true;
      continue;
    }
    const priority = type === "CHILD_OF" && refTraceId === traceId ? 0 : 1;
    references.set(`${priority}:${type}:${refTraceId}:${refSpanId}`, { type, traceId: refTraceId, spanId: refSpanId });
  }
  const sorted = [...references.keys()].sort();
  return {
    references: sorted.slice(0, MAX_REFERENCES).map((key) => references.get(key)),
    truncated: sorted.length > MAX_REFERENCES,
    malformed,
  };
}

function normalizeSpan(raw, traceId, processes) {
  const spanId = hexId(raw?.spanID, 16);
  if (!spanId || hexId(raw.traceID, 32) !== traceId ||
      !Number.isSafeInteger(raw.startTime) || raw.startTime < 0 ||
      !Number.isSafeInteger(raw.duration) || raw.duration < 0) return null;

  const process = typeof raw.processID === "string" && Object.hasOwn(processes, raw.processID)
    ? processes[raw.processID]
    : null;
  const { references, truncated, malformed } = spanReferences(raw.references, spanId, traceId);
  const parent = references.find((ref) => ref.type === "CHILD_OF" && ref.traceId === traceId)
    ?? references.find((ref) => ref.type === "CHILD_OF");
  const millisecondTime = Math.floor(raw.startTime / 1_000);
  const microsecondFraction = String(raw.startTime % 1_000).padStart(3, "0");
  return {
    span: {
      traceId,
      spanId,
      parentSpanId: parent?.spanId ?? null,
      parentTraceId: parent?.traceId ?? null,
      references,
      service: safeName(process?.serviceName),
      operation: safeOperation(raw.operationName),
      startedAt: new Date(millisecondTime).toISOString().replace("Z", `${microsecondFraction}Z`),
      startTimeUnixMicroseconds: raw.startTime,
      durationMicroseconds: raw.duration,
      ...spanAttributes(raw.tags),
    },
    malformed: malformed || (raw.tags != null && !Array.isArray(raw.tags)) || typeof raw.operationName !== "string",
    truncated,
    warned: Array.isArray(raw.warnings) && raw.warnings.length > 0,
  };
}

function compareText(left, right) {
  return left === right ? 0 : left < right ? -1 : 1;
}

function compareSpans(left, right) {
  return left.startTimeUnixMicroseconds - right.startTimeUnixMicroseconds || compareText(left.spanId, right.spanId);
}

function spanQuality(span) {
  return Number(Boolean(span.service)) + Number(Boolean(span.operation)) + Number(Boolean(span.requestId)) +
    Number(span.error) + Object.keys(span.attributes).length + span.references.length;
}

function preferSpan(existing, candidate, matchesSearch) {
  if (!existing) return candidate;
  const preference = Number(matchesSearch(candidate)) - Number(matchesSearch(existing)) ||
    Number(Boolean(candidate.parentSpanId)) - Number(Boolean(existing.parentSpanId)) ||
    spanQuality(candidate) - spanQuality(existing) ||
    compareText(JSON.stringify(existing), JSON.stringify(candidate));
  return preference > 0 ? candidate : existing;
}

function boundTrace(trace, budget) {
  const byId = new Map(trace.spans.map((span) => [span.spanId, span]));
  const selected = new Map();
  // Retain the matching span and its known ancestors before filling the rest of the budget.
  let current = trace.anchor;
  while (current && selected.size < budget && !selected.has(current.spanId)) {
    selected.set(current.spanId, current);
    current = current.parentTraceId === trace.traceId ? byId.get(current.parentSpanId) : null;
  }
  for (const span of trace.spans) {
    if (selected.size >= budget) break;
    selected.set(span.spanId, span);
  }
  const spans = [...selected.values()].sort(compareSpans);
  const omittedSpanCount = trace.spans.length - spans.length;
  const missingParentCount = spans.filter((span) => span.parentTraceId === trace.traceId && !selected.has(span.parentSpanId)).length;
  const unidentifiedServiceCount = spans.filter((span) => !span.service).length;
  const truncated = omittedSpanCount > 0 || trace.referencesTruncated;
  return {
    traceId: trace.traceId,
    matchingSpanId: trace.anchor.spanId,
    spans,
    completeness: {
      complete: !truncated && !missingParentCount && !unidentifiedServiceCount && !trace.malformedSpanCount && !trace.warned,
      truncated,
      omittedSpanCount,
      missingParentCount,
      unidentifiedServiceCount,
      malformedSpanCount: trace.malformedSpanCount,
      backendWarnings: trace.warned,
    },
  };
}

function normalizeTraces(rows, start, end, config) {
  const groups = new Map();
  const matchesSearch = (span) => span.service === SUPPORTED_SERVICE &&
    span.startTimeUnixMicroseconds >= start && span.startTimeUnixMicroseconds <= end;
  let malformedTraceCount = 0;
  let malformedSpanCount = 0;
  for (const row of rows) {
    const traceId = hexId(row?.traceID, 32);
    if (!traceId || !Array.isArray(row.spans) || row.spans.length === 0 || !isRecord(row.processes)) {
      malformedTraceCount += 1;
      continue;
    }
    if (!groups.has(traceId)) {
      groups.set(traceId, { traceId, spans: new Map(), malformedSpanCount: 0, referencesTruncated: false, warned: false });
    }
    const group = groups.get(traceId);
    group.warned ||= Array.isArray(row.warnings) && row.warnings.length > 0;
    for (const raw of row.spans) {
      const result = normalizeSpan(raw, traceId, row.processes);
      if (!result || result.malformed) {
        group.malformedSpanCount += 1;
        malformedSpanCount += 1;
      }
      if (!result) continue;
      const { span } = result;
      group.warned ||= result.warned;
      group.referencesTruncated ||= result.truncated;
      group.spans.set(span.spanId, preferSpan(group.spans.get(span.spanId), span, matchesSearch));
    }
  }

  const relevant = [];
  let unmatchedTraceCount = 0;
  for (const group of groups.values()) {
    const spans = [...group.spans.values()].sort(compareSpans);
    const anchor = spans.find(matchesSearch);
    if (!anchor) {
      unmatchedTraceCount += 1;
      continue;
    }
    relevant.push({ ...group, spans, anchor });
  }
  relevant.sort((left, right) => right.anchor.startTimeUnixMicroseconds - left.anchor.startTimeUnixMicroseconds ||
    compareText(left.traceId, right.traceId));
  const traces = [];
  let remainingSpans = config.maxSpans;
  for (const trace of relevant) {
    if (traces.length >= config.traceLimit || remainingSpans === 0) break;
    const normalized = boundTrace(trace, Math.min(config.maxSpansPerTrace, remainingSpans));
    traces.push(normalized);
    remainingSpans -= normalized.spans.length;
  }
  return { traces, malformedTraceCount, malformedSpanCount, unmatchedTraceCount, omittedTraceCount: relevant.length - traces.length };
}

export async function collectJaegerTraces(incident, {
  window,
  fetchImpl = globalThis.fetch,
  env = process.env,
} = {}) {
  if (incident?.service !== SUPPORTED_SERVICE) {
    return failure("unsupported_service", "Incident service is not configured for Jaeger collection");
  }
  const start = window?.start instanceof Date ? window.start.getTime() * 1_000 : NaN;
  const end = window?.end instanceof Date ? window.end.getTime() * 1_000 : NaN;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
    return failure("invalid_window", "Jaeger requires a valid collection window in Unix microseconds");
  }
  if (typeof fetchImpl !== "function") return failure("fetch_unavailable", "Node fetch is unavailable");

  let config;
  try {
    config = getConfig(env);
  } catch (error) {
    return failure("invalid_configuration", error.message);
  }
  // Jaeger 2.14.1's UI search uses Unix microseconds. Raw mode disables span adjustments.
  const url = new URL(`${config.baseUrl}/api/traces`);
  url.search = new URLSearchParams({ service: SUPPORTED_SERVICE, start, end, limit: config.traceLimit, raw: "true" });
  const { body, error } = await fetchCollectorJson(url, { ...config, fetchImpl });
  if (error) return { status: "FAILED", data: null, error };
  if (!isRecord(body) || !Array.isArray(body.data) || (body.errors != null && !Array.isArray(body.errors))) {
    return failure("malformed_jaeger_response", "Jaeger returned an invalid trace search response");
  }

  const { traces, malformedTraceCount, malformedSpanCount, unmatchedTraceCount, omittedTraceCount } =
    normalizeTraces(body.data, start, end, config);
  const backendErrors = body.errors ?? [];
  const searchLimitReached = body.data.length >= config.traceLimit;
  const truncated = searchLimitReached || omittedTraceCount > 0 || traces.some((trace) => trace.completeness.truncated);
  const hasErrors = malformedTraceCount > 0 || malformedSpanCount > 0 || unmatchedTraceCount > 0 || backendErrors.length > 0;
  const completeness = {
    complete: !truncated && !hasErrors && traces.every((trace) => trace.completeness.complete),
    truncated,
    searchLimitReached,
    malformedTraceCount,
    malformedSpanCount,
    unmatchedTraceCount,
    omittedTraceCount,
    backendErrorCount: backendErrors.length,
  };
  return {
    status: traces.length ? "SUCCESS" : hasErrors ? "FAILED" : "EMPTY",
    data: { source: "jaeger", window: serializeWindow(window), traces, completeness },
    error: hasErrors
      ? collectionError(
        "jaeger_trace_errors",
        "Jaeger trace search returned backend errors or invalid records",
        // Search normally reports problems via HTTP status. If supplied, only retry known transient codes.
        backendErrors.some((entry) => Number.isInteger(entry?.code) && retryableHttpStatus(entry.code)),
        traces.length > 0
      )
      : null,
  };
}
