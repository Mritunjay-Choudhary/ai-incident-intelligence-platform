import { PROCESSOR_VERSION, processingConfig } from "./contracts.js";
import { digest, sourceInput } from "./identity.js";
import { analyzeMetrics } from "./metrics.js";
import { analyzeLogs } from "./logs.js";
import { analyzeTraces } from "./traces.js";
import { correlate } from "./correlate.js";
import { buildAiContext } from "./aiContext.js";

const sources = [
  ["metrics", "prometheus", analyzeMetrics],
  ["logs", "loki", analyzeLogs],
  ["traces", "jaeger", analyzeTraces],
];

export function isUuid(value) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function iso(date) {
  if (date instanceof Date && Number.isFinite(date.getTime())) return date.toISOString();
  if (typeof date === "string" && date.length === 24 && Number.isFinite(Date.parse(date)) &&
      new Date(date).toISOString() === date) return date;
  return null;
}

function metadata(snapshot) {
  const { incident, collectionId, incidentId, status } = snapshot;
  const windowStart = iso(snapshot.windowStart);
  const windowEnd = iso(snapshot.windowEnd);
  const capturedAt = iso(snapshot.capturedAt);
  if (!windowStart || !windowEnd || windowStart >= windowEnd || !capturedAt ||
      !isUuid(collectionId) || !isUuid(incidentId) || incident?.id !== incidentId ||
      !["COMPLETE", "PARTIAL", "FAILED"].includes(status)) {
    throw new TypeError("Invalid analysis snapshot");
  }
  return {
    collection: { collectionId, capturedAt, windowStart, windowEnd, status },
    incident: {
      id: incidentId, service: incident.service === "payment-service" ? incident.service : null,
      startedAt: iso(incident.startedAt), resolvedAt: iso(incident.resolvedAt),
      status: ["OPEN", "ACKNOWLEDGED", "RESOLVED", "CLOSED", "FIRING"].includes(incident.status)
        ? incident.status : null,
      severity: ["CRITICAL", "HIGH", "MEDIUM", "LOW"].includes(incident.severity) ? incident.severity : null,
    },
  };
}

function analyzeSource(source, backend, analyze, input, window) {
  const { status, data, error, config } = input;
  const queries = Array.isArray(data?.queries) ? data.queries.slice(0, config.maxQueries) : [];
  const failedQueries = queries.filter((query) => query?.error).length;
  const problems = [];
  if (data?.legacyEvidence) problems.push("legacy_evidence_excluded");
  const mismatch = data?.window != null &&
    (data.window.start !== window.windowStart || data.window.end !== window.windowEnd);
  const unsupported = !input.service || (data?.source != null && data.source !== backend);
  if (mismatch) problems.push("window_mismatch");
  if (unsupported) problems.push("unsupported_source_or_service");
  const excluded = mismatch || unsupported;
  if (data && !data.window) problems.push("unverified_source_window");
  const output = analyze(excluded ? { ...input, status: "FAILED", data: null } : input);
  const { quality, summary } = output;
  const coverage = {
    status, excluded, pending: error?.code === "collection_pending",
    partial: error?.partial === true || (status === "SUCCESS" && (!!error || failedQueries > 0)),
    incomplete: data?.complete === false || data?.completeness?.complete === false,
    ...quality, failedQueries,
    truncated: quality.truncated || data?.truncated === true || data?.completeness?.truncated === true ||
      queries.some((query) => query?.truncated === true) ||
      (Array.isArray(data?.queries) && data.queries.length > config.maxQueries),
  };
  if (source === "metrics") coverage.validSamples = summary.validSamples;
  if (source === "logs") Object.assign(coverage, {
    entries: summary.entryCount ?? 0, errors: summary.errors?.count ?? 0,
  });
  if (source === "traces") Object.assign(coverage, {
    traces: summary.traceCount ?? 0, spans: summary.spanCount ?? 0,
    incompleteTraces: summary.incompleteTraceCount ?? 0, errorTraces: summary.errorTraceCount ?? 0,
  });
  return { ...output, coverage, limitations: [...problems, ...output.limitations] };
}

export function processEvidence(snapshot, overrides = {}) {
  const configuration = processingConfig(overrides);
  const { incident, collection } = metadata(snapshot);
  const startMs = Date.parse(collection.windowStart);
  const endMs = Date.parse(collection.windowEnd);
  const onsetMs = incident.startedAt ? Date.parse(incident.startedAt) : null;
  const resolved = ["RESOLVED", "CLOSED"].includes(incident.status) && incident.resolvedAt;
  const incidentEndMs = resolved ? Math.min(Date.parse(resolved), endMs) : endMs;
  const common = { config: configuration, service: incident.service, startMs, endMs, onsetMs, incidentEndMs };
  const result = {
    processorVersion: PROCESSOR_VERSION, collection, incident,
    sourceHashes: {}, coverage: {}, summaries: {}, findings: [], omittedFindings: 0,
    limitations: ["associations_do_not_establish_causation"],
  };
  if (onsetMs === null || onsetMs > endMs) result.limitations.push("incident_onset_unavailable_in_window");
  else if (onsetMs <= startMs) result.limitations.push("no_pre_incident_window");
  if (incidentEndMs < endMs) result.limitations.push("window_extends_beyond_resolution");
  const observations = {};
  for (const [source, backend, analyze] of sources) {
    const input = sourceInput(snapshot, source);
    result.sourceHashes[source] = digest(input);
    if (!["SUCCESS", "EMPTY", "FAILED"].includes(input.status)) input.status = "UNKNOWN";
    const output = analyzeSource(source, backend, analyze, { ...common, ...input }, collection);
    result.coverage[source] = output.coverage;
    result.summaries[source] = output.summary;
    result.limitations.push(...output.limitations.map((code) => source + "." + code));
    result.findings.push(...output.findings.map((finding) => ({ source, ...finding })));
    result.omittedFindings += output.quality.omittedFindings;
    observations[source] = output.observations;
  }
  result.findings.sort((a, b) => b.priority - a.priority);
  Object.assign(result, correlate(observations, configuration));
  const inputHash = digest({
    collection, incident: snapshot.incident, sourceHashes: result.sourceHashes, configuration,
  });
  result.inputHash = inputHash;
  const aiContext = buildAiContext(result, configuration);
  return {
    collectionId: collection.collectionId, processorVersion: PROCESSOR_VERSION,
    inputHash, configuration, result, aiContext,
  };
}
