import { analyzerResult, requestId, safeRoute, validId } from "./contracts.js";

const severities = new Set(["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL", "CRITICAL", "UNKNOWN"]);
const errorLevels = new Set(["ERROR", "FATAL", "CRITICAL"]);
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"]);
const streams = new Set(["stdout", "stderr"]);

function normalize(entry, index, { startMs, endMs, service }) {
  if (service !== "payment-service" || entry?.labels?.service !== service ||
      typeof entry.timestampNs !== "string" || !/^\d{1,19}$/.test(entry.timestampNs) ||
      !severities.has(entry.severity) || typeof entry.message !== "string" ||
      entry.message.length > 500 || !entry.message.trim() ||
      (entry.format != null && !["json", "unstructured"].includes(entry.format)) ||
      (entry.method != null && !methods.has(entry.method)) ||
      (entry.route != null && entry.route !== "unmatched" && !safeRoute(entry.route)) ||
      (entry.statusCode != null && (!Number.isInteger(entry.statusCode) || entry.statusCode < 100 || entry.statusCode > 599)) ||
      (entry.durationMs != null && (!Number.isFinite(entry.durationMs) || entry.durationMs < 0)) ||
      (entry.labels.stream != null && !streams.has(entry.labels.stream)) ||
      (entry.labels.container != null && (typeof entry.labels.container !== "string" || entry.labels.container.length > 128))) {
    return null;
  }

  const ns = BigInt(entry.timestampNs);
  const timeMs = Number(ns / 1_000_000n);
  if (timeMs < startMs || timeMs >= endMs) return null;
  const timestamp = new Date(timeMs).toISOString().replace("Z", String(ns % 1_000_000n).padStart(6, "0") + "Z");
  if (entry.timestamp != null && entry.timestamp !== timestamp) return null;

  return {
    ref: `/logsData/entries/${index}`, service, timeMs, timestampNs: ns.toString(),
    route: safeRoute(entry.route), requestId: requestId(entry.requestId),
    traceId: validId(entry.traceId, 32), spanId: validId(entry.spanId, 16),
  };
}

// Only abstract explicitly labelled, corroborated identifiers. Keep status codes,
// numbers and other text distinct. Don't infer repetition from hidden message text.
function patternKey(entry, observation) {
  if (entry.format === "unstructured" || entry.message === "Oversized structured log message omitted" ||
      entry.message.includes("[REDACTED") || entry.message.length === 500) return observation.ref;
  // Escape literal brackets before inserting placeholders.
  const template = entry.message.replaceAll("<", "<<").replace(
    /\b(request|trace|span)[_-]?id\s*[:=]\s*([\w-]+)(?=$|[\s,;])/gi,
    (match, kind, value) => {
      const key = kind.toLowerCase() + "Id";
      const id = key === "requestId" ? value : value.toLowerCase();
      return observation[key] === id ? `<${key}>` : match;
    },
  );
  return JSON.stringify([entry.severity, entry.route, entry.method, entry.statusCode, template]);
}

// Never interpolate message fragments. Only emit fixed labels from recognized
// simulator events or conventional exception and network error tokens.
function logFacts(entry) {
  const { message, severity, method, statusCode } = entry;
  const facts = { severity, ...(method && { method }), ...(statusCode && { statusCode }) };
  const description = { 500: "Internal Server Error", 502: "Bad Gateway",
    503: "Service Unavailable", 504: "Gateway Timeout" }[statusCode];
  if (description) facts.httpError = description;
  if (entry.format === "unstructured") return facts;
  if (message === "Request failed") facts.event = "Request failed";
  if (message === "Request completed") facts.event = "Request completed";
  const exception = /^(TypeError|RangeError|ReferenceError|SyntaxError|TimeoutError|AggregateError|Error)\b/.exec(message);
  const code = /\b(ETIMEDOUT|ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|EAI_AGAIN)\b/.exec(message);
  if (exception) facts.exceptionType = exception[1];
  if (code) facts.errorCode = code[1];
  if (!facts.event && statusCode >= 500) facts.event = "HTTP server error";
  return facts;
}

function recordOccurrence(group, observation) {
  group.count++;
  const ns = BigInt(observation.timestampNs);
  if (!group.first || ns < BigInt(group.first.timestampNs)) group.first = observation;
  if (!group.last || ns > BigInt(group.last.timestampNs)) group.last = observation;
}

export function analyzeLogs(input) {
  const { status, data, error, config } = input;
  const result = analyzerResult();
  const { quality, limitations, summary } = result;
  if (status !== "SUCCESS") return result;
  if (!Array.isArray(data?.entries)) {
    quality.malformed++;
    limitations.push("invalid_log_entries");
    return result;
  }
  const queries = Array.isArray(data.queries) ? data.queries.slice(0, config.maxQueries) : [];
  if (error?.partial || queries.some((query) => query?.error)) limitations.push("partial_log_queries");
  quality.truncated = data.truncated === true || queries.some((query) => query?.truncated === true) ||
    data.entries.length > config.maxEntries || (Array.isArray(data.queries) && data.queries.length > config.maxQueries);
  limitations.push("sampled_logs_only");
  const seen = new Set();
  const groups = new Map();
  Object.assign(summary, {
    entryCount: 0, severityCounts: {}, unstructuredCount: 0,
    errors: { count: 0, first: null, last: null, bySeverity: {}, byStatusCode: {}, byRoute: {} },
  });
  const { errors } = summary;
  for (const [index, entry] of data.entries.slice(0, config.maxEntries).entries()) {
    const observation = normalize(entry, index, input);
    if (!observation) {
      quality.malformed++;
      continue;
    }
    const { severity, statusCode, labels } = entry;
    // Same physical record can occur in both error and recent queries.
    const key = JSON.stringify([
      observation.timestampNs, labels.container, labels.stream, entry.format, severity, entry.message,
      observation.requestId, observation.traceId, observation.spanId, entry.method, entry.route, statusCode, entry.durationMs,
    ]);
    if (seen.has(key)) {
      quality.duplicates++;
      continue;
    }
    seen.add(key);
    result.observations.push({ ...observation, facts: { ...logFacts(entry), route: observation.route } });
    summary.entryCount++;
    summary.severityCounts[severity] = (summary.severityCounts[severity] ?? 0) + 1;
    if (entry.format === "unstructured") summary.unstructuredCount++;
    if (!errorLevels.has(severity) && !(statusCode >= 500)) continue;

    recordOccurrence(errors, observation);
    const code = statusCode ?? "unknown";
    const route = entry.route ?? "unknown";
    errors.byStatusCode[code] = (errors.byStatusCode[code] ?? 0) + 1;
    errors.byRoute[route] = (errors.byRoute[route] ?? 0) + 1;
    errors.bySeverity[severity] = (errors.bySeverity[severity] ?? 0) + 1;
    const pattern = patternKey(entry, observation);
    if (!groups.has(pattern)) {
      groups.set(pattern, { severity, statusCode: statusCode ?? null, method: entry.method ?? null,
        facts: logFacts(entry), count: 0 });
    }
    recordOccurrence(groups.get(pattern), observation);
  }
  if (summary.unstructuredCount) limitations.push("unstructured_logs");
  if (quality.malformed) limitations.push("invalid_log_entries");
  // Sort only groups within the bounded entry scan. Stable ties retain collector order.
  summary.errorPatterns = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, config.maxGroups);
  quality.omittedFindings = groups.size - summary.errorPatterns.length;
  quality.truncated ||= quality.omittedFindings > 0;
  for (const { first, last, count, statusCode, facts } of summary.errorPatterns) {
    result.findings.push({
      code: count > 1 ? "repeated_log_error" : "log_error", priority: count > 1 ? 80 : 55,
      route: first.route, refs: first === last ? [first.ref] : [first.ref, last.ref],
      facts: { ...facts, count, statusCode, firstMs: first.timeMs, lastMs: last.timeMs },
    });
  }
  return result;
}
