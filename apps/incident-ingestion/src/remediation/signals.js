import { safeRoute } from "../analysis/contracts.js";
import { createEvidenceResolver } from "../analysis/identity.js";
import { SUPPORTED_SERVICE } from "./catalog.js";

export const SOURCES = Object.freeze(["metrics", "logs", "traces"]);
const paths = {
  metrics: /^\/metricsData\/queries\/\d+\/series\/\d+(?:\/samples\/\d+)?$/,
  logs: /^\/logsData\/entries\/\d+$/,
  traces: /^\/tracesData\/traces\/\d+\/spans\/\d+$/,
};
const errorRate = "http_5xx_error_rate_by_route";
const errorPercentage = "http_5xx_error_percentage";

export function readSignals(snapshot, result, slowTraceMs) {
  const resolver = createEvidenceResolver(snapshot, result);
  const matching = Object.fromEntries(SOURCES.map((source) => [source, resolver.matchesSource(source)]));
  const signals = { errors: [], latency: [], scrapesDown: [], scrapesUp: [], zeroErrors: [] };
  let missingPointer = false;
  function read(source, ref) {
    const coverage = result.coverage[source];
    if (!matching[source] || coverage?.status !== "SUCCESS" || coverage.excluded || coverage.pending) return null;
    try {
      if (typeof ref !== "string" || ref.length > 100 || !paths[source].test(ref)) throw new Error();
      return resolver.resolve(ref);
    } catch {
      missingPointer = true;
      return null;
    }
  }

  const series = new Map(result.summaries.metrics.series.map((row) => [row.ref, row]));
  for (const row of series.values()) {
    if (row.query === errorRate && !safeRoute(row.route)) continue;
    if ((row.query !== "prometheus_target_health" || row.overall.latest !== 1) &&
        (![errorRate, errorPercentage].includes(row.query) || row.incident?.max !== 0)) continue;
    if (!read("metrics", row.ref)) continue;
    const signal = {
      source: "metrics", refs: [row.ref], route: safeRoute(row.route),
      time: Date.parse(row.overall.latestAt), from: Date.parse(row.incident?.minAt),
    };
    if (row.query === "prometheus_target_health") signals.scrapesUp.push(signal);
    else signals.zeroErrors.push(signal);
  }
  for (const { code, source, refs, facts } of result.findings) {
    if (source === "metrics" && ["target_down", "latency_spike", "error_rate_increase", "error_percentage_increase"].includes(code)) {
      const sampleRef = refs.at(-1);
      const sample = read(source, sampleRef);
      if (!sample) continue;
      const row = series.get(sampleRef.replace(/\/samples\/\d+$/, ""));
      if (!row || row.query !== facts.query) continue;
      const signal = {
        source, refs: code === "target_down" ? [sampleRef] : [sampleRef, row.ref], route: safeRoute(row.route),
        time: Date.parse(sample.timestamp), latestAt: Date.parse(row.overall.latestAt),
        correctable: (row.query === errorRate &&
          row.overall.latest - row.baseline.mean >= facts.thresholdErrorsPerSecond) ||
          (row.query === "request_latency_p95_by_route" &&
          row.overall.latest - row.baseline.max >= facts.thresholdSeconds),
      };
      if (code === "target_down") signals.scrapesDown.push(signal);
      else if (code === "latency_spike") signals.latency.push(signal);
      else signals.errors.push(signal);
    }
    if (source === "logs" && ["log_error", "repeated_log_error"].includes(code)) {
      for (const ref of refs) {
        const log = read(source, ref);
        if (log?.labels?.service !== SUPPORTED_SERVICE || !(log.statusCode >= 500 && log.statusCode <= 599)) continue;
        signals.errors.push({
          source, refs: [ref], route: safeRoute(log.route),
          time: Number(BigInt(log.timestampNs) / 1_000_000n), correctable: log.method === "POST",
        });
      }
    }
    if (source === "traces" && ["trace_with_errors", "operation_with_errors", "slow_observed_trace"].includes(code)) {
      for (const ref of refs) {
        const span = read(source, ref);
        if (span?.service !== SUPPORTED_SERVICE) continue;
        const signal = {
          source, refs: [ref], route: safeRoute(span.attributes?.httpRoute),
          time: span.startTimeUnixMicroseconds / 1000,
          correctable: span.operation === "POST /api/payments" && !facts.incomplete,
        };
        if (code === "slow_observed_trace") {
          signal.correctable &&= span.durationMicroseconds >= 1000 * slowTraceMs;
          signals.latency.push(signal);
        } else if (span.attributes?.httpStatusCode >= 500 && span.attributes.httpStatusCode <= 599) {
          signals.errors.push(signal);
        }
      }
    }
  }
  return { ...signals, matching, missingPointer };
}

export function conflictingSignals(signals) {
  const { scrapesDown, scrapesUp, zeroErrors, errors } = signals;
  if (scrapesDown.length && scrapesUp.length) return [scrapesDown[0], scrapesUp[0]];
  for (const zero of zeroErrors) {
    // Require a comparable route and a zero observation evaluated after the
    // event within the collector's five-minute rate lookback.
    const error = errors.find((error) => error.source !== "metrics" &&
      (!zero.route || zero.route === error.route) && error.time >= zero.from &&
      error.time <= zero.time && zero.time - error.time <= 300_000);
    if (error) return [zero, error];
  }
  return [];
}
