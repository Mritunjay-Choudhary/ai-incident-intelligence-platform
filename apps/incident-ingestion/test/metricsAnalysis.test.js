import assert from "node:assert/strict";
import test from "node:test";
import { processingConfig } from "../src/analysis/contracts.js";
import { analyzeMetrics } from "../src/analysis/metrics.js";
import { collectPrometheusMetrics } from "../src/workers/prometheusMetricsCollector.js";

const route = "/api/payments";
const startMs = Date.parse("2026-12-01T00:00:00.000Z");
const onsetMs = startMs + 30_000;
const endMs = startMs + 60_000;
const instant = (i) => new Date(startMs + 15_000 * i).toISOString();
const sample = (value, i) => ({ timestamp: instant(i), value });
const matrix = (name, values) => ({
  name, resultType: "matrix", series: [{ labels: { route }, samples: values.map(sample) }],
});
function analyze(queries, options = {}, overrides = {}) {
  return analyzeMetrics({
    status: "SUCCESS", data: { queries }, startMs, onsetMs, endMs,
    service: "payment-service", config: processingConfig(options), ...overrides,
  });
}

test("actual Prometheus collector output retains rates, window increase, instant gauges and quantile units", async () => {
  const service = "payment-service";
  const collector = await collectPrometheusMetrics({ service }, {
    env: {}, window: { start: new Date(startMs), end: new Date(endMs) },
    fetchImpl: async (url) => {
      const promql = url.searchParams.get("query");
      const range = url.pathname.endsWith("query_range");
      const metric = promql.includes("route") ? { route } : {};
      if (promql.includes("increase(")) metric.status_code = "503";
      const values = [0, 0, 2, 4].map((value, i) => [startMs / 1000 + 15 * i, String(value)]);
      const value = [endMs / 1000, promql.startsWith("up{") ? "0" : "12"];
      return Response.json({
        status: "success",
        data: { resultType: range ? "matrix" : "vector", result: [range ? { metric, values } : { metric, value }] },
      });
    },
  });
  assert.equal(collector.status, "SUCCESS");
  const before = structuredClone(collector);
  const result = analyze([], {}, collector);
  assert.deepEqual(before, collector);
  assert.deepEqual(result, analyze([], {}, collector));
  const { series } = result.summary;
  assert.equal(series.length, 9);
  assert.deepEqual(series.map((s) => s.unit), [
    "requests_per_second", "errors_per_second", "percent", "seconds", "seconds", "seconds",
    "estimated_requests", "requests", "up",
  ]);
  assert.equal(series[6].statusCode, 503);
  assert.equal(series[6].overall.latest, 12);
  assert.equal(series[6].incident, null);
  assert.equal(series[7].change, null);
  assert.deepEqual(series[0].change, { absolute: 3, relativeRatio: null });
  assert.deepEqual(result.findings.map((f) => f.code), [
    "error_rate_increase", "error_percentage_increase", "latency_spike", "latency_spike", "latency_spike", "target_down",
  ]);
  assert.equal(result.findings[1].facts.thresholdPercentagePoints, 1);
  assert.ok(result.limitations.includes("quantile_samples_not_period_percentiles"));
  assert.deepEqual(result.summary.affectedRoutes, [route]);
  for (const { refs } of result.findings) {
    for (const ref of refs) {
      const item = ref.slice(1).split("/").reduce((node, key) => node[key], { metricsData: collector.data });
      assert.ok(item);
    }
  }
});

test("baseline excludes onset and statistics use original indices and timestamps despite out-of-order input", () => {
  const query = matrix("request_rate_by_route", [12, 8, 4, 1, 3]);
  query.series[0].samples.reverse();
  const result = analyze([query]);
  const [series] = result.summary.series;
  assert.equal(series.baseline.validCount, 2);
  assert.equal(series.incident.validCount, 3);
  assert.equal(series.overall.min, 1);
  assert.equal(series.overall.max, 12);
  assert.equal(series.overall.latest, 3);
  assert.equal(series.overall.mean, 5.6);
  assert.equal(series.incident.peakAt, instant(2));
  assert.equal(series.incident.peakRef, "/metricsData/queries/0/series/0/samples/2");
  assert.ok(Math.abs(series.change.relativeRatio + 11 / 15) < 1e-10);
  assert.equal(result.findings[0].code, "traffic_drop");
  assert.equal(result.observations[0].timeMs, startMs + 45_000);
  assert.equal(result.observations[0].ref, "/metricsData/queries/0/series/0/samples/1");
  assert.equal(analyze([query], { trafficChangeRatio: 0.8 }).findings.length, 0);
});

test("missing or sparse periods suppress comparisons and undefined samples are distinct from zero", () => {
  const query = matrix("http_5xx_error_percentage", [1, 0, 10, 15]);
  query.series[0].samples[0] = { ...sample(null, 0), sampleStatus: "UNDEFINED", reason: "prometheus_nan" };
  const sparse = analyze([query]);
  assert.equal(sparse.summary.validSamples, 3);
  assert.equal(sparse.summary.undefinedSamples, 1);
  assert.equal(sparse.summary.series[0].baseline.mean, 0);
  assert.equal(sparse.summary.series[0].change, null);
  assert.deepEqual(sparse.findings, []);
  const missing = analyze([query], {}, { onsetMs: startMs - 1 });
  assert.ok(missing.limitations.includes("missing_baseline"));
  assert.equal(missing.summary.series[0].change, null);
  assert.deepEqual(analyze([query], {}, { onsetMs: null }).observations, []);
  query.series[0].samples.length = 1;
  const empty = analyze([query], {}, { status: "EMPTY" });
  assert.equal(empty.summary.undefinedSamples, 1);
  assert.equal(empty.summary.series[0].overall.mean, null);
  assert.equal(empty.summary.validSamples, 0);
});

test("query failures, malformed data and duplicate timestamps leave independent valid series usable", () => {
  const query = matrix("request_latency_p95_by_route", [0.1, 0.1, 1, 0.2]);
  query.series[0].labels = { route: "/private-placeholder", instance: "hidden-instance" };
  query.series[0].samples.push(sample(4, 1), sample(1, -1), sample(NaN, 4), null);
  const failed = { name: "request_rate_by_route", resultType: "matrix", error: { code: "unavailable" } };
  const result = analyze([failed, query, null, { name: "unknown" }]);
  assert.equal(result.quality.failedQueries, 1);
  assert.equal(result.quality.outsideWindow, 1);
  assert.equal(result.quality.malformed, 4);
  assert.equal(result.quality.duplicates, 1);
  assert.equal(result.findings[0].code, "latency_spike");
  assert.equal(result.findings[0].facts.peakIncrease, 0.9);
  assert.doesNotMatch(JSON.stringify(result), /private-placeholder|hidden-instance/);
  assert.equal(analyze([failed, query], {}, { status: "FAILED" }).summary.validSamples, 0);
});

test("query, series and sample caps constrain aggregate work and suppress comparisons on cut series", () => {
  const query = matrix("request_rate_by_route", [1, 1, 10, 10, 10]);
  query.series = Array(1000).fill(query.series[0]);
  const result = analyze([query, query], { maxQueries: 1, maxSeries: 2, maxSamples: 9 });
  assert.equal(result.summary.inspectedSamples, 9);
  assert.equal(result.summary.series.length, 2);
  assert.equal(result.quality.truncated, true);
  assert.equal(result.summary.series[1].change, null);
  assert.deepEqual(result.findings.map((f) => f.code), ["traffic_increase"]);
});

test("stable series and an available target produce no alerts", () => {
  const target = { name: "prometheus_target_health", resultType: "vector",
    series: [{ labels: {}, samples: [sample(1, 4)] }] };
  assert.deepEqual(analyze([matrix("request_rate_by_route", [5, 5, 5, 5]), target]).findings, []);
});

test("an unrepresentable relative change is unavailable even when the absolute difference is finite", () => {
  const { MIN_VALUE, MAX_VALUE } = Number;
  const query = matrix("request_rate_by_route", [MIN_VALUE, MIN_VALUE, MAX_VALUE, MAX_VALUE]);
  const result = analyze([query]);
  const [series] = result.summary.series;
  assert.equal(series.incident.mean, MAX_VALUE);
  assert.deepEqual(series.change, { absolute: MAX_VALUE, relativeRatio: null });
  assert.ok(result.limitations.includes("ratio_out_of_range"));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});
