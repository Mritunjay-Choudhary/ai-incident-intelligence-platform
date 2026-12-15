// Bump when changing interpretation, output shape or ranking.
export const PROCESSOR_VERSION = "1.0.0";
export const CONTEXT_VERSION = 1;

const defaults = Object.freeze({
  maxQueries: 16, maxSeries: 500, maxSamples: 90_000,
  maxEntries: 2_000, maxTraces: 200, maxSpans: 10_000,
  maxGroups: 100, maxFindings: 40, maxCorrelations: 50,
  budgetBytes: 24 * 1024, toleranceMs: 15_000,
  minPeriodSamples: 2, errorRateIncrease: 0.1, errorPercentagePoints: 1,
  latencyIncreaseSeconds: 0.25, trafficChangeRatio: 0.5, slowTraceMs: 1000,
});

export function processingConfig(overrides = {}) {
  const config = { ...defaults };
  for (const [key, value] of Object.entries(overrides)) {
    const limit = key.startsWith("max");
    const integer = limit || ["budgetBytes", "toleranceMs", "minPeriodSamples"].includes(key);
    const ceiling = limit ? defaults[key] * 2 : key === "budgetBytes" ? 1024 * 1024 : 3_600_000;
    if (!Object.hasOwn(defaults, key) || !Number.isFinite(value) || value > ceiling ||
        (integer && !Number.isSafeInteger(value)) ||
        (["maxFindings", "maxCorrelations", "toleranceMs"].includes(key) ? value < 0 : value <= 0)) {
      throw new RangeError("Invalid processing configuration");
    }
    config[key] = value;
  }
  return Object.freeze(config);
}

const routes = new Set([
  "/metrics", "/health", "/ready", "/api/dev/readiness", "/api/faults",
  "/api/faults/error", "/api/faults/latency", "/api/payments",
  "/api/payments/test-error",
]);
export function safeRoute(value) {
  return routes.has(value) ? value : null;
}

export function validId(value, width) {
  return typeof value === "string" && value.length === width && /^[a-f0-9]+$/i.test(value)
    && !/^0+$/.test(value) ? value.toLowerCase() : null;
}

export function requestId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : null;
}

// analyzeMetrics / analyzeLogs / analyzeTraces receive
// { status, data, error, startMs, endMs, onsetMs, incidentEndMs, service, config }.
// Time fields are epoch milliseconds. onsetMs may be null. Source data is read-only.
// refs are JSON pointers rooted at IncidentContext, using original array indices.
// findings: { code, priority (1..100, higher first), refs: string[], route?, facts? }
// facts carry bounded numeric/boolean fields with units in names or a fixed unit enum.
// observations (internal join only): { ref, timeMs, service, route, traceId?, spanId?, requestId? }
// Include each usable log/span and relevant metric sample peaks. Never copy arbitrary text.
// summary is source-specific JSON. limitations are fixed codes. Count omitted findings
// in quality.omittedFindings if dropped before global ranking.
export function analyzerResult() {
  return {
    summary: {}, findings: [], observations: [], limitations: [],
    quality: { malformed: 0, duplicates: 0, truncated: false, omittedFindings: 0 },
  };
}
