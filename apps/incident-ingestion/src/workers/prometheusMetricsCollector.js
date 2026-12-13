const SERVICE_TO_PROMETHEUS_JOB = Object.freeze({
  "payment-service": "payment-service",
});

const DEFAULT_BASELINE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_RANGE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_SAMPLES = 10_000;
const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_DIAGNOSTIC_SERIES = 100;
const RATE_WINDOW = "5m";

function parsePositiveNumber(value, fallback, name, { integer = false } = {}) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || (integer && !Number.isInteger(parsed))) {
    throw new Error(`${name} must be a positive ${integer ? "integer" : "number"}`);
  }
  return parsed;
}

export function getPrometheusConfig(env = process.env) {
  const rawBaseUrl = env.PROMETHEUS_URL || "http://prometheus:9090";
  let baseUrl;
  try {
    baseUrl = new URL(rawBaseUrl);
  } catch {
    throw new Error("PROMETHEUS_URL must be a valid absolute URL");
  }
  if (!(["http:", "https:"].includes(baseUrl.protocol)) || !baseUrl.hostname ||
      baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new Error("PROMETHEUS_URL must be an HTTP(S) URL without credentials, query, or fragment");
  }

  return {
    baseUrl: baseUrl.toString().replace(/\/$/, ""),
    timeoutMs: parsePositiveNumber(env.PROMETHEUS_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, "PROMETHEUS_TIMEOUT_MS", { integer: true }),
    baselineMs: parsePositiveNumber(env.PROMETHEUS_BASELINE_MS, DEFAULT_BASELINE_MS, "PROMETHEUS_BASELINE_MS", { integer: true }),
    maxRangeMs: parsePositiveNumber(env.PROMETHEUS_MAX_RANGE_MS, DEFAULT_MAX_RANGE_MS, "PROMETHEUS_MAX_RANGE_MS", { integer: true }),
    maxSamples: parsePositiveNumber(env.PROMETHEUS_MAX_SAMPLES, DEFAULT_MAX_SAMPLES, "PROMETHEUS_MAX_SAMPLES", { integer: true }),
  };
}

function validDate(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function deriveCollectionWindow(incident, capturedAt, {
  baselineMs = DEFAULT_BASELINE_MS,
  maxRangeMs = DEFAULT_MAX_RANGE_MS,
} = {}) {
  const incidentStart = validDate(incident?.startedAt);
  const isResolved = incident?.status === "RESOLVED" || incident?.status === "CLOSED";
  const end = isResolved ? validDate(incident.resolvedAt) : validDate(capturedAt);
  const alertStarts = (incident?.alerts ?? [])
    .map(({ alert }) => validDate(alert?.startsAt))
    .filter(Boolean);

  if (!incidentStart) throw new Error("Incident startedAt is missing or invalid");
  if (!end) {
    throw new Error(isResolved
      ? "Resolved incident resolvedAt timestamp is missing or invalid"
      : "Collection end timestamp is missing or invalid");
  }

  const earliestStart = [incidentStart, ...alertStarts]
    .reduce((earliest, candidate) => candidate < earliest ? candidate : earliest);
  let start = new Date(earliestStart.getTime() - baselineMs);
  if (start >= end) throw new Error("Collection window start must be earlier than its end");
  if (end.getTime() - start.getTime() > maxRangeMs) {
    start = new Date(end.getTime() - maxRangeMs);
  }
  if (start >= end) throw new Error("Configured maximum range produces an invalid collection window");

  return { start, end };
}

export function selectQueryStepSeconds(window) {
  const rangeMs = window.end.getTime() - window.start.getTime();
  if (rangeMs <= 60 * 60 * 1000) return 15;
  if (rangeMs <= 3 * 60 * 60 * 1000) return 30;
  return 60;
}

function errorFor(code, message) {
  return { code, message };
}

function errorCode(error) {
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return "request_timeout";
  return /^[A-Z0-9_]{1,40}$/.test(error?.code ?? "") ? error.code : "prometheus_request_failed";
}

function parsePrometheusValue(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) {
    return null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

async function readResponseText(response) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) throw new Error("response_too_large");
    return text;
  }

  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error("response_too_large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function normalizeResponse(body, expectedResultType, maxSamples) {
  if (body?.status === "error") throw new Error("prometheus_query_error");
  if (!body || body.status !== "success" || !body.data || body.data.resultType !== expectedResultType ||
      !Array.isArray(body.data.result)) {
    throw new Error("malformed_prometheus_response");
  }

  let sampleCount = 0;
  const series = body.data.result.map((item) => {
    if (!item || !item.metric || typeof item.metric !== "object" || Array.isArray(item.metric)) {
      throw new Error("malformed_prometheus_series");
    }
    const labels = {};
    for (const [key, value] of Object.entries(item.metric)) {
      if (typeof key !== "string" || typeof value !== "string") throw new Error("malformed_prometheus_labels");
      labels[key] = value;
    }
    const rawSamples = expectedResultType === "matrix"
      ? item.values
      : item.value ? [item.value] : null;
    if (!Array.isArray(rawSamples)) throw new Error("malformed_prometheus_samples");
    const samples = rawSamples.map((sample) => {
      if (!Array.isArray(sample) || sample.length !== 2) throw new Error("malformed_prometheus_sample");
      const timestamp = Number(sample[0]);
      if (!Number.isFinite(timestamp)) throw new Error("malformed_prometheus_sample");
      const rawValue = sample[1];
      const undefinedReasons = {
        NaN: "prometheus_nan",
        "+Inf": "positive_infinity",
        "-Inf": "negative_infinity",
      };
      if (typeof rawValue === "string" && Object.hasOwn(undefinedReasons, rawValue)) {
        sampleCount += 1;
        if (sampleCount > maxSamples) throw new Error("sample_limit_exceeded");
        return {
          timestamp: new Date(timestamp * 1000).toISOString(),
          value: null,
          sampleStatus: "UNDEFINED",
          reason: undefinedReasons[rawValue],
        };
      }
      const value = parsePrometheusValue(rawValue);
      if (value === null) throw new Error("malformed_prometheus_sample");
      sampleCount += 1;
      if (sampleCount > maxSamples) throw new Error("sample_limit_exceeded");
      return { timestamp: new Date(timestamp * 1000).toISOString(), value };
    });
    return { labels, samples };
  });
  return { resultType: expectedResultType, series };
}

function boundedCounts(counts) {
  if (!Array.isArray(counts)) return { counts: null, omitted: 0 };
  return {
    counts: counts.slice(0, MAX_DIAGNOSTIC_SERIES),
    omitted: Math.max(0, counts.length - MAX_DIAGNOSTIC_SERIES),
  };
}

function logRangeQueryDiagnostics(logger, diagnostic) {
  try {
    const rawCounts = boundedCounts(diagnostic.rawValuesPerSeries);
    const normalizedCounts = boundedCounts(diagnostic.normalizedSamplesPerSeries);
    logger?.info?.("Prometheus range query diagnostics", {
      queryName: diagnostic.queryName,
      endpointPath: diagnostic.endpointPath,
      start: diagnostic.start,
      end: diagnostic.end,
      step: diagnostic.step,
      rawSeriesCount: diagnostic.rawSeriesCount,
      rawValuesPerSeries: rawCounts.counts,
      rawSeriesCountsOmitted: rawCounts.omitted,
      normalizedSamplesPerSeries: normalizedCounts.counts,
      normalizedSeriesCountsOmitted: normalizedCounts.omitted,
      ...(diagnostic.failureCode ? { failureCode: diagnostic.failureCode } : {}),
    });
  } catch {
    // Diagnostic logging must not change collection behavior.
  }
}

function durationSelector(window) {
  return `${Math.max(1, Math.ceil((window.end.getTime() - window.start.getTime()) / 1000))}s`;
}

function buildQueries(job, window) {
  const selector = `{job="${job}"}`;
  const errorSelector = `{job="${job}", status_code=~"5.."}`;
  const duration = durationSelector(window);
  const range = (name, promql) => ({ name, endpoint: "query_range", resultType: "matrix", promql });
  const instant = (name, promql) => ({ name, endpoint: "query", resultType: "vector", promql });

  return [
    range("request_rate_by_route", `sum by (route) (rate(http_requests_total${selector}[${RATE_WINDOW}]))`),
    range("http_5xx_error_rate_by_route", `sum by (route) (rate(http_requests_total${errorSelector}[${RATE_WINDOW}]))`),
    range("http_5xx_error_percentage", `100 * sum(rate(http_requests_total${errorSelector}[${RATE_WINDOW}])) / sum(rate(http_requests_total${selector}[${RATE_WINDOW}]))`),
    ...[0.50, 0.95, 0.99].map((quantile) => range(
      `request_latency_p${Math.round(quantile * 100)}_by_route`,
      `histogram_quantile(${quantile}, sum by (le, route) (rate(http_request_duration_seconds_bucket${selector}[${RATE_WINDOW}])))`
    )),
    instant("request_volume_by_route_and_status", `sum by (route, status_code) (increase(http_requests_total${selector}[${duration}]))`),
    instant("requests_in_progress", `http_requests_in_progress${selector}`),
    instant("prometheus_target_health", `up{job="${job}"}`),
  ];
}

async function executeQuery(query, window, stepSeconds, config, fetchImpl, logger) {
  const url = new URL(`${config.baseUrl}/api/v1/${query.endpoint}`);
  const params = new URLSearchParams({ query: query.promql });
  if (query.endpoint === "query_range") {
    params.set("start", String(window.start.getTime() / 1000));
    params.set("end", String(window.end.getTime() / 1000));
    params.set("step", String(stepSeconds));
    const generatedSamples = Math.floor((window.end.getTime() - window.start.getTime()) / (stepSeconds * 1000)) + 1;
    if (generatedSamples > config.maxSamples) {
      return { query, error: errorFor("sample_limit_exceeded", "Prometheus query would exceed the configured sample limit") };
    }
  } else {
    params.set("time", String(window.end.getTime() / 1000));
  }
  url.search = params.toString();

  const diagnostic = query.endpoint === "query_range" ? {
    queryName: query.name,
    endpointPath: url.pathname,
    start: params.get("start"),
    end: params.get("end"),
    step: params.get("step"),
    rawSeriesCount: null,
    rawValuesPerSeries: null,
    normalizedSamplesPerSeries: null,
    failureCode: null,
  } : null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) {
      if (diagnostic) diagnostic.failureCode = `http_${response.status}`;
      return { query, error: errorFor(`http_${response.status}`, "Prometheus returned a non-success HTTP status") };
    }
    const text = await readResponseText(response);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      if (diagnostic) diagnostic.failureCode = "malformed_json";
      return { query, error: errorFor("malformed_json", "Prometheus returned malformed JSON") };
    }
    if (diagnostic && body?.data?.resultType === "matrix" && Array.isArray(body.data.result)) {
      diagnostic.rawSeriesCount = body.data.result.length;
      diagnostic.rawValuesPerSeries = body.data.result.map((series) =>
        Array.isArray(series?.values) ? series.values.length : null
      );
    }
    const normalized = normalizeResponse(body, query.resultType, config.maxSamples);
    if (diagnostic) {
      diagnostic.normalizedSamplesPerSeries = normalized.series.map((series) => series.samples.length);
    }
    return { query, ...normalized };
  } catch (error) {
    const knownCollectorErrors = new Set([
      "response_too_large",
      "sample_limit_exceeded",
      "prometheus_query_error",
      "malformed_prometheus_response",
      "malformed_prometheus_series",
      "malformed_prometheus_labels",
      "malformed_prometheus_samples",
      "malformed_prometheus_sample",
    ]);
    const code = knownCollectorErrors.has(error?.message) ? error.message : errorCode(error);
    if (diagnostic) diagnostic.failureCode = code;
    return { query, error: errorFor(code, code === "request_timeout"
      ? "Prometheus request timed out"
      : code === "response_too_large"
        ? "Prometheus response exceeded the configured size limit"
        : code === "sample_limit_exceeded"
          ? "Prometheus response exceeded the configured sample limit"
          : code === "prometheus_query_error"
            ? "Prometheus rejected the query"
          : "Prometheus request failed") };
  } finally {
    clearTimeout(timer);
    if (diagnostic) logRangeQueryDiagnostics(logger, diagnostic);
  }
}

function failedCollection(window, stepSeconds, code, message) {
  return {
    status: "FAILED",
    partial: false,
    data: { source: "prometheus", window: window ? serializeWindow(window) : null, stepSeconds, queries: [] },
    error: { code, message },
  };
}

function serializeWindow(window) {
  return { start: window.start.toISOString(), end: window.end.toISOString() };
}

export async function collectPrometheusMetrics(incident, {
  capturedAt = new Date(),
  fetchImpl = globalThis.fetch,
  env = process.env,
  logger = console,
} = {}) {
  let config;
  try {
    config = getPrometheusConfig(env);
  } catch (error) {
    let fallbackWindow;
    try {
      fallbackWindow = deriveCollectionWindow(incident, capturedAt);
    } catch {
      throw new Error("Incident collection window is invalid");
    }
    return failedCollection(fallbackWindow, selectQueryStepSeconds(fallbackWindow), "invalid_configuration", error.message);
  }

  let window;
  try {
    window = deriveCollectionWindow(incident, capturedAt, config);
  } catch (error) {
    throw error;
  }

  const stepSeconds = selectQueryStepSeconds(window);
  if (!fetchImpl) return failedCollection(window, stepSeconds, "fetch_unavailable", "Node fetch is unavailable");

  const job = SERVICE_TO_PROMETHEUS_JOB[incident?.service];
  if (!job) {
    return failedCollection(window, stepSeconds, "unsupported_service", "Incident service is not configured for Prometheus collection");
  }

  const queries = buildQueries(job, window);
  const results = await Promise.all(queries.map((query) => executeQuery(query, window, stepSeconds, config, fetchImpl, logger)));
  const errors = results.filter((result) => result.error).map((result) => ({
    query: result.query.name,
    code: result.error.code,
    message: result.error.message,
  }));
  const completed = results.filter((result) => !result.error);
  const useful = completed.some((result) => result.series.length > 0 && result.series.some((series) =>
    series.samples.some((sample) => sample.sampleStatus !== "UNDEFINED" && sample.value !== null)
  ));
  const hasFailures = errors.length > 0;
  const status = results.length === errors.length ? "FAILED" : useful ? "SUCCESS" : hasFailures ? "FAILED" : "EMPTY";

  return {
    status,
    partial: hasFailures && completed.length > 0,
    data: {
      source: "prometheus",
      window: serializeWindow(window),
      stepSeconds,
      queries: results.map((result) => result.error
        ? { name: result.query.name, resultType: result.query.resultType, error: result.error }
        : { name: result.query.name, resultType: result.resultType, series: result.series }),
    },
    error: errors.length > 0 ? { code: "query_failures", partial: completed.length > 0, errors } : null,
  };
}
