import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
const {
  collectPrometheusMetrics,
  deriveCollectionWindow,
  getPrometheusConfig,
  selectQueryStepSeconds,
} = await import("../src/workers/prometheusMetricsCollector.js");
const { persistContextSnapshot } = await import("../src/workers/contextSnapshot.js");
const { contextCollectionJobId } = await import("../src/queue/contextQueue.js");
const { processContextCollectionJob } = await import("../src/workers/contextJobProcessor.js");

const capturedAt = new Date("2026-12-13T12:00:00.000Z");
const incident = {
  id: randomUUID(),
  service: "payment-service",
  status: "FIRING",
  startedAt: new Date("2026-12-13T11:00:00.000Z"),
  resolvedAt: null,
  alerts: [{ alert: { startsAt: new Date("2026-12-13T11:01:00.000Z") } }],
};
const env = {
  PROMETHEUS_URL: "http://prometheus:9090",
  PROMETHEUS_TIMEOUT_MS: "100",
  PROMETHEUS_BASELINE_MS: "300000",
  PROMETHEUS_MAX_RANGE_MS: "21600000",
  PROMETHEUS_MAX_SAMPLES: "10000",
};

function responseFor(url, { result = [{ metric: { route: "/api/payments" }, values: [[capturedAt.getTime() / 1000, "0.5"]] }], status = 200 } = {}) {
  const matrix = url.pathname.endsWith("query_range");
  return new Response(JSON.stringify({
    status: "success",
    data: { resultType: matrix ? "matrix" : "vector", result: matrix ? result : result.map(({ metric }) => ({ metric, value: [capturedAt.getTime() / 1000, "1"] })) },
  }), { status, headers: { "content-type": "application/json" } });
}

function fetchAllResults(options = {}) {
  const requested = [];
  return {
    requested,
    fetchImpl: async (url) => {
      requested.push(new URL(url));
      return responseFor(new URL(url), options);
    },
  };
}

test("Prometheus collector queries verified metrics and normalizes successful results", async () => {
  const mock = fetchAllResults();
  const result = await collectPrometheusMetrics(incident, { capturedAt, env, fetchImpl: mock.fetchImpl });

  assert.equal(result.status, "SUCCESS");
  assert.equal(result.partial, false);
  assert.equal(mock.requested.length, 9);
  assert.equal(mock.requested.filter((url) => url.pathname.endsWith("query_range")).length, 6);
  assert.equal(mock.requested.filter((url) => url.pathname.endsWith("/query")).length, 3);
  assert.ok(mock.requested.every((url) => url.searchParams.get("query").includes('job="payment-service"')));
  const rate = result.data.queries.find(({ name }) => name === "request_rate_by_route");
  assert.equal(rate.series[0].labels.route, "/api/payments");
  assert.equal(rate.series[0].samples[0].value, 0.5);
  assert.equal(rate.series[0].samples[0].timestamp, "2026-12-13T12:00:00.000Z");
  const volume = mock.requested.find((url) => url.searchParams.get("query").includes("increase("));
  assert.ok(volume.pathname.endsWith("/query"));
});

test("range-query diagnostics log bounded request and per-series counts without query data", async () => {
  const entries = [];
  const result = await collectPrometheusMetrics(incident, {
    capturedAt,
    env,
    logger: { info: (...args) => entries.push(args) },
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("query_range")) {
        return new Response(JSON.stringify({
          status: "success",
          data: {
            resultType: "matrix",
            result: [
              { metric: { route: "/one" }, values: [[capturedAt.getTime() / 1000, "0.1"], [capturedAt.getTime() / 1000 + 60, "0.2"]] },
              { metric: { route: "/two" }, values: [[capturedAt.getTime() / 1000, "0.3"]] },
            ],
          },
        }));
      }
      return responseFor(parsed);
    },
  });

  assert.equal(result.status, "SUCCESS");
  assert.equal(entries.length, 6);
  for (const [message, fields] of entries) {
    assert.equal(message, "Prometheus range query diagnostics");
    assert.equal(fields.endpointPath, "/api/v1/query_range");
    assert.equal(fields.start, "1797159300");
    assert.equal(fields.end, "1797163200");
    assert.equal(fields.step, "30");
    assert.equal(fields.rawSeriesCount, 2);
    assert.deepEqual(fields.rawValuesPerSeries, [2, 1]);
    assert.deepEqual(fields.normalizedSamplesPerSeries, [2, 1]);
    assert.equal(fields.rawSeriesCountsOmitted, 0);
    assert.equal(fields.normalizedSeriesCountsOmitted, 0);
    assert.doesNotMatch(JSON.stringify(fields), /0\.1|\/one|\/two|promql|query:/);
  }
});

test("failed range queries log request details without fabricated response counts", async () => {
  const entries = [];
  await collectPrometheusMetrics(incident, {
    capturedAt,
    env,
    logger: { info: (...args) => entries.push(args) },
    fetchImpl: async () => new Response("private", { status: 503 }),
  });
  assert.equal(entries.length, 6);
  for (const [, fields] of entries) {
    assert.equal(fields.endpointPath, "/api/v1/query_range");
    assert.equal(fields.rawSeriesCount, null);
    assert.equal(fields.rawValuesPerSeries, null);
    assert.equal(fields.normalizedSamplesPerSeries, null);
    assert.equal(fields.failureCode, "http_503");
    assert.doesNotMatch(JSON.stringify(fields), /private|http:\/\//);
  }
});

test("adaptive range steps follow collection duration and are applied to every range query", async () => {
  const cases = [
    { durationMs: 60 * 60 * 1000, step: 15 },
    { durationMs: 60 * 60 * 1000 + 1, step: 30 },
    { durationMs: 3 * 60 * 60 * 1000, step: 30 },
    { durationMs: 3 * 60 * 60 * 1000 + 1, step: 60 },
  ];

  for (const { durationMs, step } of cases) {
    const window = {
      start: new Date(capturedAt.getTime() - durationMs),
      end: capturedAt,
    };
    assert.equal(selectQueryStepSeconds(window), step);

    const incidentForRange = {
      ...incident,
      startedAt: new Date(window.start.getTime() + 5 * 60 * 1000),
      alerts: [],
    };
    const mock = fetchAllResults();
    const result = await collectPrometheusMetrics(incidentForRange, { capturedAt, env, fetchImpl: mock.fetchImpl });
    assert.equal(result.data.stepSeconds, step);
    const rangeRequests = mock.requested.filter((url) => url.pathname.endsWith("query_range"));
    assert.equal(rangeRequests.length, 6);
    assert.ok(rangeRequests.every((url) => url.searchParams.get("step") === String(step)));
    assert.ok(Math.abs(
      Number(rangeRequests[0].searchParams.get("end")) - Number(rangeRequests[0].searchParams.get("start")) - durationMs / 1000
    ) < 0.000001);
  }
});

test("all successful queries with no results are EMPTY", async () => {
  const mock = fetchAllResults({ result: [] });
  const result = await collectPrometheusMetrics(incident, { capturedAt, env, fetchImpl: mock.fetchImpl });
  assert.equal(result.status, "EMPTY");
  assert.equal(result.error, null);
  assert.ok(result.data.queries.every(({ series }) => series.length === 0));
});

test("HTTP errors, malformed JSON, and timeouts are captured without raw bodies", async () => {
  const httpError = await collectPrometheusMetrics(incident, {
    capturedAt, env, fetchImpl: async () => new Response("private raw body", { status: 503 }),
  });
  assert.equal(httpError.status, "FAILED");
  assert.equal(httpError.error.errors[0].code, "http_503");
  assert.doesNotMatch(JSON.stringify(httpError), /private raw body/);

  const malformedJson = await collectPrometheusMetrics(incident, {
    capturedAt, env, fetchImpl: async () => new Response("{not-json"),
  });
  assert.equal(malformedJson.error.errors[0].code, "malformed_json");

  const timedOut = await collectPrometheusMetrics(incident, {
    capturedAt,
    env: { ...env, PROMETHEUS_TIMEOUT_MS: "5" },
    fetchImpl: (_url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }),
  });
  assert.equal(timedOut.error.errors[0].code, "request_timeout");
});

test("NaN, positive infinity, and negative infinity are normalized as undefined samples", async () => {
  const result = await collectPrometheusMetrics(incident, {
    capturedAt,
    env,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const query = parsed.searchParams.get("query");
      if (query === 'sum by (route) (rate(http_requests_total{job="payment-service"}[5m]))') {
        return new Response(JSON.stringify({ status: "success", data: {
          resultType: "matrix", result: [{ metric: { route: "/payment" }, values: [
            [capturedAt.getTime() / 1000, "NaN"],
            [capturedAt.getTime() / 1000 + 1, "+Inf"],
            [capturedAt.getTime() / 1000 + 2, "-Inf"],
          ] }],
        } }));
      }
      return responseFor(parsed);
    },
  });
  assert.equal(result.status, "SUCCESS");
  assert.equal(result.partial, false);
  const query = result.data.queries.find(({ name }) => name === "request_rate_by_route");
  assert.deepEqual(query.series[0].samples.map(({ value, sampleStatus, reason }) => ({ value, sampleStatus, reason })), [
    { value: null, sampleStatus: "UNDEFINED", reason: "prometheus_nan" },
    { value: null, sampleStatus: "UNDEFINED", reason: "positive_infinity" },
    { value: null, sampleStatus: "UNDEFINED", reason: "negative_infinity" },
  ]);
  assert.equal(result.error, null);
});

test("mixed finite and undefined samples preserve finite values and keep the query useful", async () => {
  const result = await collectPrometheusMetrics(incident, {
    capturedAt,
    env,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      if (parsed.searchParams.get("query") === 'sum by (route) (rate(http_requests_total{job="payment-service"}[5m]))') {
        return new Response(JSON.stringify({ status: "success", data: {
          resultType: "matrix", result: [{ metric: { route: "/payment" }, values: [
            [capturedAt.getTime() / 1000, "0.5"],
            [capturedAt.getTime() / 1000 + 1, "NaN"],
          ] }],
        } }));
      }
      return responseFor(parsed);
    },
  });
  const query = result.data.queries.find(({ name }) => name === "request_rate_by_route");
  assert.equal(query.series[0].samples[0].value, 0.5);
  assert.equal(query.series[0].samples[1].value, null);
  assert.equal(result.status, "SUCCESS");
  assert.equal(result.partial, false);
});

test("entirely undefined results produce EMPTY rather than FAILED", async () => {
  const undefinedResponse = (url) => {
    const matrix = url.pathname.endsWith("query_range");
    const sample = [capturedAt.getTime() / 1000, "NaN"];
    const series = matrix
      ? [{ metric: { route: "/payment" }, values: [sample] }]
      : [{ metric: { route: "/payment" }, value: sample }];
    return new Response(JSON.stringify({
      status: "success",
      data: { resultType: matrix ? "matrix" : "vector", result: series },
    }));
  };
  const result = await collectPrometheusMetrics(incident, { capturedAt, env, fetchImpl: async (url) => undefinedResponse(new URL(url)) });
  assert.equal(result.status, "EMPTY");
  assert.equal(result.partial, false);
  assert.equal(result.error, null);
  assert.ok(result.data.queries.every(({ series }) => series[0].samples[0].sampleStatus === "UNDEFINED"));
});

test("malformed Prometheus sample responses fail that query without reclassifying valid samples", async () => {
  const result = await collectPrometheusMetrics(incident, {
    capturedAt,
    env,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      if (parsed.searchParams.get("query") === 'sum by (route) (rate(http_requests_total{job="payment-service"}[5m]))') {
        return new Response(JSON.stringify({ status: "success", data: {
          resultType: "matrix", result: [{ metric: { route: "/bad" }, values: [[capturedAt.getTime() / 1000, "not-a-sample"]] }],
        } }));
      }
      return responseFor(parsed);
    },
  });
  assert.equal(result.status, "SUCCESS");
  assert.equal(result.partial, true);
  const failed = result.data.queries.find(({ name }) => name === "request_rate_by_route");
  assert.equal(failed.error.code, "malformed_prometheus_sample");
  assert.equal(result.error.code, "query_failures");
});

test("unknown services do not trigger Prometheus requests", async () => {
  let calls = 0;
  const result = await collectPrometheusMetrics({ ...incident, service: "unknown" }, {
    capturedAt, env, fetchImpl: async () => { calls += 1; },
  });
  assert.equal(calls, 0);
  assert.equal(result.status, "FAILED");
  assert.equal(result.error.code, "unsupported_service");
});

test("invalid configuration and invalid collection windows are rejected safely", async () => {
  assert.throws(() => getPrometheusConfig({ PROMETHEUS_URL: "https://user:secret@example.test" }), /without credentials/);
  assert.throws(() => deriveCollectionWindow({ ...incident, startedAt: null }, capturedAt), /startedAt/);
  assert.throws(() => deriveCollectionWindow(incident, new Date("2026-12-13T10:00:00Z")), /earlier than its end/);
  assert.throws(() => deriveCollectionWindow({ ...incident, status: "RESOLVED", resolvedAt: null }, capturedAt), /resolvedAt/);

  const result = await collectPrometheusMetrics(incident, {
    capturedAt, env: { ...env, PROMETHEUS_URL: "not-a-url" }, fetchImpl: async () => assert.fail("must not fetch"),
  });
  assert.equal(result.status, "FAILED");
  assert.equal(result.error.code, "invalid_configuration");
  assert.ok(result.data.window.start < result.data.window.end);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test("maximum range and generated range samples are bounded", async () => {
  const oldIncident = { ...incident, startedAt: new Date("2020-01-01T00:00:00Z"), alerts: [] };
  const mock = fetchAllResults();
  const result = await collectPrometheusMetrics(oldIncident, {
    capturedAt,
    env: { ...env, PROMETHEUS_MAX_RANGE_MS: "60000", PROMETHEUS_MAX_SAMPLES: "2" },
    fetchImpl: mock.fetchImpl,
  });
  assert.equal(new Date(result.data.window.end).getTime() - new Date(result.data.window.start).getTime(), 60_000);
  assert.equal(result.partial, true);
  assert.ok(result.data.queries.filter(({ name }) => name !== "request_volume_by_route_and_status" && name !== "requests_in_progress" && name !== "prometheus_target_health")
    .every(({ error }) => error?.code === "sample_limit_exceeded"));
  assert.ok(mock.requested.every((url) => Number(url.searchParams.get("end")) - Number(url.searchParams.get("start")) <= 60));
});

function snapshot(collectionId, overrides = {}) {
  return {
    collectionId,
    incidentId: incident.id,
    capturedAt,
    windowStart: new Date("2026-12-13T10:55:00Z"),
    windowEnd: capturedAt,
    status: "PARTIAL",
    metricsStatus: "SUCCESS",
    logsStatus: "FAILED",
    tracesStatus: "FAILED",
    metricsData: { source: "prometheus", queries: [{ name: "request_rate_by_route", series: [{ labels: {}, samples: [{ timestamp: capturedAt.toISOString(), value: 1 }] }] }] },
    logsData: null,
    tracesData: null,
    metricsError: null,
    logsError: { code: "collector_not_implemented", message: "Loki collection is not implemented" },
    tracesError: { code: "collector_not_implemented", message: "Jaeger collection is not implemented" },
    ...overrides,
  };
}

test("snapshot persistence is idempotent and transient failures preserve successful query evidence", async () => {
  const records = new Map();
  const prismaClient = {
    async $transaction(callback) {
      return callback({
        incidentContext: {
          async createMany({ data }) {
            if (!records.has(data[0].collectionId)) records.set(data[0].collectionId, structuredClone(data[0]));
            return { count: 1 };
          },
          async findUnique({ where }) { return structuredClone(records.get(where.collectionId) ?? null); },
          async update({ where, data }) {
            const row = records.get(where.collectionId);
            Object.assign(row, structuredClone(data));
            return structuredClone(row);
          },
        },
      });
    },
  };
  const collectionId = randomUUID();
  await persistContextSnapshot(prismaClient, snapshot(collectionId));
  const retry = snapshot(collectionId, {
    metricsStatus: "FAILED",
    metricsData: { source: "prometheus", queries: [{ name: "request_rate_by_route", error: { code: "request_timeout", message: "Prometheus request timed out" } }] },
    metricsError: { code: "request_timeout", message: "Prometheus request timed out" },
  });
  const persisted = await persistContextSnapshot(prismaClient, retry);
  assert.equal(records.size, 1);
  assert.equal(persisted.metricsStatus, "SUCCESS");
  assert.equal(persisted.metricsData.queries[0].series[0].samples[0].value, 1);
  assert.equal(persisted.metricsError, null);
});

test("worker loads service and persists a context snapshot for the existing BullMQ payload", async () => {
  const collectionId = randomUUID();
  let saved;
  const prismaClient = {
    incident: { findUnique: async () => incident },
    $transaction: async (callback) => callback({
      incidentContext: {
        createMany: async ({ data }) => { saved ??= structuredClone(data[0]); return { count: 1 }; },
        findUnique: async () => structuredClone(saved),
        update: async ({ data }) => Object.assign(saved, structuredClone(data)),
      },
    }),
  };
  const result = await processContextCollectionJob({
    id: contextCollectionJobId(collectionId),
    data: { incidentId: incident.id, collectionId },
  }, {
    prismaClient,
    capturedAt,
    collectMetrics: async (loadedIncident) => {
      assert.equal(loadedIncident.service, "payment-service");
      return {
        status: "SUCCESS", partial: false,
        data: { source: "prometheus", window: { start: "2026-12-13T10:55:00.000Z", end: capturedAt.toISOString() }, stepSeconds: 15, queries: [] },
        error: null,
      };
    },
    logger: { info() {} },
  });
  assert.equal(result.accepted, true);
  assert.equal(saved.collectionId, collectionId);
  assert.equal(saved.metricsStatus, "SUCCESS");
  assert.equal(saved.status, "PARTIAL");
});
