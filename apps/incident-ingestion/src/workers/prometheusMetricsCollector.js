import {
  collectionError,
  collectorBaseUrl,
  fetchCollectorJson,
  positiveInteger,
  serializeWindow,
  shouldRetryCollectionError,
} from "./contextCollector.js";
import { deriveCollectionWindow, getCollectionWindowConfig } from "./contextWindow.js";

export { deriveCollectionWindow } from "./contextWindow.js";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_SAMPLES = 10_000;
const MAX_RESPONSE_BYTES = 1_000_000;
const RATE_WINDOW = "5m";

export function getPrometheusConfig(env = process.env) {
  return { ...getPrometheusRequestConfig(env), ...getCollectionWindowConfig(env) };
}

function getPrometheusRequestConfig(env) {
  return {
    baseUrl: collectorBaseUrl(env, "PROMETHEUS_URL", "http://prometheus:9090"),
    timeoutMs: positiveInteger(env, "PROMETHEUS_TIMEOUT_MS", DEFAULT_TIMEOUT_MS, 2_147_483_647),
    maxSamples: positiveInteger(env, "PROMETHEUS_MAX_SAMPLES", DEFAULT_MAX_SAMPLES),
  };
}
export function selectQueryStepSeconds(window) {
  const rangeMs = window.end.getTime() - window.start.getTime();
  if (rangeMs <= 60 * 60 * 1000) return 15;
  if (rangeMs <= 3 * 60 * 60 * 1000) return 30;
  return 60;
}

function parsePrometheusValue(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) {
    return null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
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

async function executeQuery(query, window, stepSeconds, config, fetchImpl) {
  const url = new URL(`${config.baseUrl}/api/v1/${query.endpoint}`);
  const params = new URLSearchParams({ query: query.promql });
  if (query.endpoint === "query_range") {
    params.set("start", String(window.start.getTime() / 1000));
    params.set("end", String(window.end.getTime() / 1000));
    params.set("step", String(stepSeconds));
    const generatedSamples = Math.floor((window.end.getTime() - window.start.getTime()) / (stepSeconds * 1000)) + 1;
    if (generatedSamples > config.maxSamples) {
      return collectionError("sample_limit_exceeded", "Prometheus query would exceed the configured sample limit");
    }
  } else {
    params.set("time", String(window.end.getTime() / 1000));
  }
  url.search = params.toString();

  const result = await fetchCollectorJson(url, {
    fetchImpl,
    timeoutMs: config.timeoutMs,
    maxResponseBytes: MAX_RESPONSE_BYTES,
  });
  if (result.error) return result.error;

  try {
    return normalizeResponse(result.body, query.resultType, config.maxSamples);
  } catch (error) {
    const code = /^(response_too_large|sample_limit_exceeded|prometheus_query_error|malformed_prometheus_\w+)$/
      .test(error.message) ? error.message : "malformed_prometheus_sample";
    return collectionError(code, "Prometheus query response could not be normalized");
  }
}

function hasUsableSamples(query) {
  return query.series?.some((series) => series.samples.some((sample) => Number.isFinite(sample.value)));
}

function summarizeMetrics(data) {
  const errors = data.queries.filter((query) => query.error)
    .map(({ name, error }) => ({ query: name, ...error }));
  const useful = data.queries.some(hasUsableSamples);
  const partial = errors.length > 0 && errors.length < data.queries.length;
  const error = errors.length > 0 ? {
    code: "query_failures",
    partial,
    retryable: errors.some(shouldRetryCollectionError),
    errors,
  } : null;

  return { status: useful ? "SUCCESS" : error ? "FAILED" : "EMPTY", partial, data, error };
}

function failedCollection(window, code, message) {
  return {
    status: "FAILED",
    partial: false,
    data: { source: "prometheus", window: serializeWindow(window), stepSeconds: selectQueryStepSeconds(window), queries: [] },
    error: collectionError(code, message),
  };
}

export function mergePrometheusResults(previous, incoming) {
  if (!previous.data?.queries?.length || !incoming.data?.queries?.length) return incoming;
  const queries = new Map(previous.data.queries.map((query) => [query.name, query]));
  for (const query of incoming.data.queries) {
    const old = queries.get(query.name);
    if (!old || (old.error && (!query.error || shouldRetryCollectionError(old.error))) ||
        (!hasUsableSamples(old) && hasUsableSamples(query))) {
      queries.set(query.name, query);
    }
  }
  return summarizeMetrics({ ...previous.data, ...incoming.data, queries: [...queries.values()] });
}

export async function collectPrometheusMetrics(incident, {
  capturedAt = new Date(),
  window,
  previous,
  fetchImpl = globalThis.fetch,
  env = process.env,
} = {}) {
  let config;
  let windowConfig;
  try {
    config = getPrometheusRequestConfig(env);
    if (!window) windowConfig = getCollectionWindowConfig(env);
  } catch (error) {
    return failedCollection(window ?? deriveCollectionWindow(incident, capturedAt), "invalid_configuration", error.message);
  }
  window ??= deriveCollectionWindow(incident, capturedAt, windowConfig);
  if (!fetchImpl) return failedCollection(window, "fetch_unavailable", "Node fetch is unavailable");

  if (incident?.service !== "payment-service") {
    return failedCollection(window, "unsupported_service", "Incident service is not configured for Prometheus collection");
  }

  const stepSeconds = selectQueryStepSeconds(window);
  const savedQueries = new Map(previous?.data?.queries?.map((query) => [query.name, query]));
  const queries = await Promise.all(buildQueries(incident.service, window).map(async (query) => {
    const saved = savedQueries.get(query.name);
    if (saved && !shouldRetryCollectionError(saved.error)) return saved;

    const result = await executeQuery(query, window, stepSeconds, config, fetchImpl);
    return result.code
      ? { name: query.name, resultType: query.resultType, error: result }
      : { name: query.name, ...result };
  }));

  return summarizeMetrics({ source: "prometheus", window: serializeWindow(window), stepSeconds, queries });
}
