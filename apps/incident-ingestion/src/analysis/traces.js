import { createHash } from "node:crypto";
import { analyzerResult, requestId, safeRoute, validId } from "./contracts.js";

// Preserve grouping without propagating arbitrary service and operation names.
function label(value) {
  if (typeof value !== "string" || !value.length || value.length > 160) return null;
  if (["middleware - patched", "middleware - metricsMiddleware", "middleware - jsonParser"].includes(value) ||
      safeRoute(/^request handler - (\/\S+)$/.exec(value)?.[1])) return value;
  const http = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)(?: (\/\S+))?$/.exec(value);
  if (value === "payment-service" || (http && (!http[2] || safeRoute(http[2])))) return value;
  return "sha256:" + createHash("sha256").update(value).digest("hex");
}

function operationFacts(operation) {
  return operation && !operation.startsWith("sha256:") ? { operation } : {};
}

function readSpan(raw, traceId, ref) {
  const spanId = validId(raw?.spanId, 16);
  if (!spanId || validId(raw.traceId, 32) !== traceId) return null;
  const { startTimeUnixMicroseconds: start, durationMicroseconds: duration } = raw;
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(duration) ||
      duration < 0 || !Number.isSafeInteger(start + duration) || typeof raw.error !== "boolean") return null;

  const parentSpanId = validId(raw.parentSpanId, 16);
  const parentTraceId = validId(raw.parentTraceId, 32);
  const invalidParent = (raw.parentSpanId != null || raw.parentTraceId != null) &&
    (!parentSpanId || !parentTraceId || (parentSpanId === spanId && parentTraceId === traceId));
  const operation = label(raw.operation);
  const status = raw.attributes?.httpStatusCode;
  const route = safeRoute(raw.attributes?.httpRoute);
  const observation = {
    facts: {
      ...operationFacts(operation), ...(route && { route }), error: raw.error, durationMs: duration / 1000,
      ...(Number.isInteger(status) && status >= 100 && status <= 599 && { statusCode: status }),
    },
    ref, traceId, spanId, parentTraceId, parentSpanId,
    timeMs: start / 1000, requestId: requestId(raw.requestId),
    service: label(raw.service), route,
  };
  return {
    observation, invalidParent, start, end: start + duration, durationMs: duration / 1000,
    operation, error: raw.error,
  };
}

function collectTraces(rows, config, quality) {
  const traces = new Map();
  let remaining = config.maxSpans;
  quality.truncated ||= rows.length > config.maxTraces;
  for (let i = 0; i < Math.min(rows.length, config.maxTraces); i++) {
    const row = rows[i];
    const id = validId(row?.traceId, 32);
    if (!id || !Array.isArray(row.spans) || !row.spans.length) {
      quality.malformed++;
      continue;
    }
    if (traces.has(id)) quality.duplicates++;
    const trace = traces.get(id) ?? { spans: new Map(), incomplete: false };
    traces.set(id, trace);
    const count = Math.min(remaining, row.spans.length);
    remaining -= count;
    const truncated = count < row.spans.length || row.completeness?.truncated === true;
    quality.truncated ||= truncated;
    trace.incomplete ||= truncated || row.completeness?.complete !== true;
    for (let j = 0; j < count; j++) {
      const span = readSpan(row.spans[j], id, `/tracesData/traces/${i}/spans/${j}`);
      if (!span || span.invalidParent) {
        quality.malformed++;
        trace.incomplete = true;
        if (!span) continue;
      }
      const { spanId } = span.observation;
      if (trace.spans.has(spanId)) quality.duplicates++;
      else trace.spans.set(spanId, span);
    }
  }
  return traces;
}

function recordOperation(groups, span, maxGroups, quality) {
  const { service, ref, route } = span.observation;
  if (!service || !span.operation) {
    quality.unidentifiedOperationSpans++;
    return;
  }
  const key = JSON.stringify([service, span.operation, route]);
  if (!groups.has(key)) {
    if (groups.size >= maxGroups) {
      quality.truncated = true;
      quality.ungroupedSpans++;
      return;
    }
    groups.set(key, {
      service, operation: span.operation, route, spanCount: 0, errorSpanCount: 0,
      maxDurationMs: span.durationMs, slowestRef: ref, errorRef: null,
    });
  }
  const group = groups.get(key);
  group.spanCount++;
  if (span.error) {
    group.errorSpanCount++;
    group.errorRef ??= ref;
  }
  if (span.durationMs > group.maxDurationMs) {
    group.maxDurationMs = span.durationMs;
    group.slowestRef = ref;
  }
}

function representative(span, facts) {
  return { ...span.observation, ...facts };
}

function summarizeTrace(trace, groups, result, config) {
  const { summary, quality, observations } = result;
  let first, last, failure;
  let errorSpanCount = 0;
  for (const span of trace.spans.values()) {
    const { parentSpanId, parentTraceId, traceId, service } = span.observation;
    observations.push(span.observation);
    if (!service) trace.incomplete = true;
    if (parentTraceId === traceId && parentSpanId && !trace.spans.has(parentSpanId)) {
      summary.missingParentCount++;
      trace.incomplete = true;
    }
    if (!first || span.start < first.start) first = span;
    if (!last || span.end > last.end) last = span;
    if (span.error) {
      errorSpanCount++;
      // Prefer an identifiable failure over an anonymous internal span.
      if (!failure || (!failure.observation.facts.operation && span.observation.facts.operation)) failure = span;
    }
    recordOperation(groups, span, config.maxGroups, quality);
  }
  // Elapsed extent of observed spans, including related services and any gaps.
  const observedDurationMs = (last.end - first.start) / 1000;
  const refs = [...new Set([first.observation.ref, last.observation.ref, failure?.observation.ref].filter(Boolean))];
  const facts = { observedDurationMs, errorSpanCount, incomplete: trace.incomplete };
  if (failure) {
    summary.errorTraceCount++;
    summary.errorSpanCount += errorSpanCount;
    if (!summary.failedExample || summary.failedExample.errorSpanCount < errorSpanCount) {
      summary.failedExample = representative(failure, facts);
    }
    result.findings.push({ code: "trace_with_errors", priority: 75, refs,
      facts: { ...facts, failedSpan: failure.observation.facts } });
  }
  if (observedDurationMs >= config.slowTraceMs) {
    summary.slowTraceCount++;
    if (!summary.slowExample || summary.slowExample.observedDurationMs < observedDurationMs) {
      summary.slowExample = representative(first, facts);
    }
    result.findings.push({ code: "slow_observed_trace", priority: 55, refs,
      facts: { ...facts, earliestSpan: first.observation.facts, lastEndingSpan: last.observation.facts } });
  }
  if (trace.incomplete) summary.incompleteTraceCount++;
  return observedDurationMs;
}

export function analyzeTraces({ status, data, config, startMs, endMs, service }) {
  const result = analyzerResult();
  const { quality, summary, limitations } = result;
  quality.truncated = data?.completeness?.truncated === true;
  quality.ungroupedSpans = 0;
  quality.unidentifiedOperationSpans = 0;
  quality.unmatchedTraces = 0;
  if (status !== "SUCCESS") return result;
  if (!Array.isArray(data?.traces) || !data.traces.length) {
    quality.malformed++;
    return result;
  }
  Object.assign(summary, {
    errorTraceCount: 0, errorSpanCount: 0, slowTraceCount: 0, incompleteTraceCount: 0,
    missingParentCount: 0, observedDurationMs: null,
  });
  const groups = new Map();
  const durations = [];
  for (const trace of collectTraces(data.traces, config, quality).values()) {
    if (!trace.spans.size) continue;
    // Mirror Jaeger's inclusive search. Related spans may extend beyond either boundary.
    const anchored = trace.spans.values().some((span) => span.observation.service === service &&
      span.start >= startMs * 1000 && span.start <= endMs * 1000);
    if (!anchored) {
      quality.unmatchedTraces++;
      continue;
    }
    durations.push(summarizeTrace(trace, groups, result, config));
  }
  summary.traceCount = durations.length;
  summary.spanCount = result.observations.length;
  if (durations.length) {
    durations.sort((a, b) => a - b);
    summary.observedDurationMs = {
      min: durations[0], max: durations.at(-1),
      mean: durations.reduce((a, b) => a + b, 0) / durations.length,
      p95: durations[Math.ceil(0.95 * durations.length) - 1],
    };
    limitations.push("observed_span_extent_only");
  }
  summary.operations = [...groups.values()];
  for (const group of summary.operations) {
    if (!group.errorSpanCount) continue;
    result.findings.push({
      code: "operation_with_errors", priority: 65, route: group.route, refs: [group.errorRef],
      facts: { ...operationFacts(group.operation), errorSpanCount: group.errorSpanCount, spanCount: group.spanCount },
    });
  }
  if (summary.incompleteTraceCount || data.completeness?.complete === false) limitations.push("incomplete_traces");
  if (quality.ungroupedSpans) limitations.push("operation_group_limit");
  if (quality.unidentifiedOperationSpans) limitations.push("unidentified_operations");
  if (quality.unmatchedTraces) limitations.push("traces_without_matching_span");
  return result;
}
