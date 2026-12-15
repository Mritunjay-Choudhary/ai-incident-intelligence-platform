import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { UnrecoverableError } from "bullmq";
import { collectionError, serializeWindow } from "../src/workers/contextCollector.js";
import { collectPrometheusMetrics } from "../src/workers/prometheusMetricsCollector.js";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
const { contextCollectionJobId } = await import("../src/queue/contextQueue.js");
const { processContextCollectionJob } = await import("../src/workers/contextJobProcessor.js");
const { Prisma } = await import("../dist/generated/prisma/client.js");

const capturedAt = new Date("2026-12-13T12:00:00.000Z");
const expectedWindow = { start: "2026-12-13T10:55:00.000Z", end: capturedAt.toISOString() };
const outage = collectionError("request_timeout", "Backend timed out", true);
const malformed = collectionError("malformed_json", "Backend returned malformed JSON");
const empty = { status: "EMPTY", data: null, error: null };
const evidence = (value) => ({ status: "SUCCESS", data: { value }, error: null });
const failure = (error) => ({ status: "FAILED", data: null, error });

function fixture() {
  const incidentId = randomUUID();
  const collectionId = randomUUID();
  const job = { id: contextCollectionJobId(collectionId), data: { incidentId, collectionId } };
  const state = {
    incident: {
      id: incidentId,
      service: "payment-service",
      startedAt: new Date("2026-12-13T11:05:00.000Z"),
      alerts: [{ alert: { startsAt: new Date("2026-12-13T11:00:00.000Z") } }],
      status: "FIRING",
      resolvedAt: null,
    },
    row: null,
    inserts: 0,
    merges: 0,
    writes: 0,
    log: [],
  };
  let lock = Promise.resolve();
  const find = async () => structuredClone(state.row);
  const prismaClient = {
    incident: { findUnique: async () => structuredClone(state.incident) },
    incidentContext: {
      findUnique: find,
      findUniqueOrThrow: find,
      async createMany({ data, skipDuplicates }) {
        assert.equal(skipDuplicates, true);
        if (!state.row) {
          state.inserts++;
          state.row = structuredClone(data[0]);
        }
      },
    },
    async $transaction(callback, options) {
      assert.equal(options.isolationLevel, "ReadCommitted");
      let unlock;
      try {
        return await callback({
          async $queryRaw(parts, id) {
            assert.match(parts.join("?"), /"collectionId" = \?::uuid FOR NO KEY UPDATE/);
            assert.equal(id, collectionId);
            const wait = lock;
            lock = new Promise((resolve) => { unlock = resolve; });
            await wait;
            state.merges++;
          },
          incidentContext: {
            async findUniqueOrThrow() {
              assert.ok(unlock, "merge must lock the reserved row before reading");
              return find();
            },
            async update({ data }) {
              if (state.failWrite) throw new Error("database unavailable");
              await new Promise((resolve) => setImmediate(resolve));
              for (const [key, value] of Object.entries(data)) {
                state.row[key] = value === Prisma.DbNull ? null : structuredClone(value);
              }
              state.writes++;
              return find();
            },
          },
        });
      } finally {
        unlock?.();
      }
    },
  };
  const run = (overrides = {}, jobOverrides = {}) => processContextCollectionJob({ ...job, ...jobOverrides }, {
    prismaClient,
    capturedAt,
    env: {},
    logger: { info: (_message, summary) => state.log.push(summary) },
    collectMetrics: async () => evidence("metrics"),
    collectLogs: async () => evidence("logs"),
    collectTraces: async () => evidence("traces"),
    ...overrides,
  });
  return { job, state, run };
}

test("all sources use the reserved window and duplicate jobs skip completed sources", async () => {
  const { state, run } = fixture();
  const calls = [];
  const collect = (source) => async (_incident, { window }) => {
    assert.deepEqual(serializeWindow(window), expectedWindow);
    assert.deepEqual(serializeWindow({ start: state.row.windowStart, end: state.row.windowEnd }), expectedWindow);
    calls.push(source);
    return evidence(source);
  };
  const options = { collectMetrics: collect("metrics"), collectLogs: collect("logs"), collectTraces: collect("traces") };
  const first = await run(options);
  const duplicate = await run({ ...options, capturedAt: new Date("2026-12-14T12:00:00Z") });
  assert.equal(first.status, "COMPLETE");
  assert.deepEqual(duplicate, first);
  assert.deepEqual(calls, ["metrics", "logs", "traces"]);
  assert.equal(state.inserts, 1);
  assert.equal(state.writes, 1);
});

test("successful empty sources complete a snapshot and are skipped on duplicates", async () => {
  const { state, run } = fixture();
  const collectEmpty = async () => empty;
  const options = { collectMetrics: collectEmpty, collectLogs: collectEmpty, collectTraces: collectEmpty };
  assert.equal((await run(options)).status, "COMPLETE");
  assert.deepEqual([state.row.metricsStatus, state.row.logsStatus, state.row.tracesStatus], ["EMPTY", "EMPTY", "EMPTY"]);
  assert.equal((await run()).status, "COMPLETE");
  assert.equal(state.merges, 1);
});

test("transient failures persist partial evidence before retrying only the failed sources", async () => {
  const { state, run } = fixture();
  const secret = "private backend payload";
  await assert.rejects(run({
    collectLogs: async () => empty,
    collectTraces: async () => { throw new Error(secret); },
  }), /Retryable context collection failures: traces/);
  assert.equal(state.row.status, "PARTIAL");
  assert.equal(state.row.metricsStatus, "SUCCESS");
  assert.equal(state.row.logsStatus, "EMPTY");
  assert.equal(state.row.tracesError.code, "collector_failed");
  assert.doesNotMatch(JSON.stringify([state.row, state.log]), /private backend payload/);

  state.incident.status = "RESOLVED";
  state.incident.resolvedAt = new Date("2026-12-13T12:30:00Z");
  state.incident.startedAt = null;
  const result = await run({
    capturedAt: new Date("2026-12-13T13:00:00Z"),
    env: { PROMETHEUS_MAX_RANGE_MS: "invalid after reservation" },
    collectTraces: async (_incident, options) => {
      assert.deepEqual(serializeWindow(options.window), expectedWindow);
      assert.equal(options.capturedAt.toISOString(), expectedWindow.end);
      assert.equal(options.previous.status, "FAILED");
      return evidence("retried traces");
    },
  }, { attemptsMade: 1 });
  assert.equal(result.status, "COMPLETE");
  assert.equal(state.row.logsStatus, "EMPTY");
  assert.equal(state.row.tracesData.value, "retried traces");
  assert.equal(state.log.at(-1).attempt, 2);
});

test("total transient failure still fails the final BullMQ attempt after persisting FAILED", async () => {
  const { state, run } = fixture();
  const fail = async () => failure(outage);
  await assert.rejects(run({
    collectMetrics: fail, collectLogs: fail, collectTraces: fail,
  }, { attemptsMade: 4, opts: { attempts: 5 } }), /Retryable context collection failures: metrics, logs, traces/);
  assert.equal(state.row.status, "FAILED");
  assert.equal(state.log[0].attempt, 5);
});

test("permanent source failures are recorded and do not request a retry", async () => {
  const { state, run } = fixture();
  const fail = async () => failure(malformed);
  assert.equal((await run({ collectMetrics: fail, collectLogs: fail, collectTraces: fail })).status, "FAILED");
  assert.equal((await run()).status, "FAILED");
  assert.equal(state.writes, 1);
  assert.deepEqual(state.log[0].retrySources, []);
});

test("invalid jobs, missing incidents, and invalid initial windows are unrecoverable", async () => {
  const { state, run } = fixture();
  await assert.rejects(run({}, { id: "incorrect" }), UnrecoverableError);
  await assert.rejects(run({}, { data: {} }), UnrecoverableError);
  const incident = state.incident;
  state.incident = null;
  await assert.rejects(run(), UnrecoverableError);
  state.incident = { ...incident, status: "RESOLVED", resolvedAt: null };
  await assert.rejects(run(), UnrecoverableError);
  assert.equal(state.row, null);
});

test("failed persistence leaves a durable reservation for recovery", async () => {
  const { state, run } = fixture();
  state.failWrite = true;
  await assert.rejects(run(), /database unavailable/);
  assert.equal(state.row.metricsError.code, "collection_pending");
  state.failWrite = false;
  const result = await run({
    capturedAt: new Date("2026-12-13T13:00:00Z"),
    collectMetrics: async (_incident, { window }) => {
      assert.deepEqual(serializeWindow(window), expectedWindow);
      return evidence("metrics");
    },
  });
  assert.equal(result.status, "COMPLETE");
  assert.equal(state.inserts, 1);
});

test("overlapping attempts use one window and merge complementary query and source evidence", async () => {
  const { state, run } = fixture();
  let arrivals = 0;
  const bothCollecting = Promise.withResolvers();
  const query = (name, result) => ({ name, ...result });
  const sample = { series: [{ labels: {}, samples: [{ value: 1 }] }] };
  function options(index) {
    return {
      capturedAt: new Date(capturedAt.getTime() + index * 60_000),
      collectMetrics: async (_incident, { window }) => {
        assert.equal(window.end.getTime(), state.row.windowEnd.getTime());
        arrivals++;
        if (arrivals === 2) bothCollecting.resolve();
        await bothCollecting.promise;
        return {
          status: "SUCCESS",
          data: { window: serializeWindow(window), queries: [
            query("first", index === 0 ? sample : { error: outage }),
            query("second", index === 1 ? sample : { error: outage }),
          ] },
          error: { ...outage, partial: true },
        };
      },
      collectLogs: async () => index === 0 ? evidence("logs") : empty,
      collectTraces: async () => index === 1 ? evidence("traces") : failure(outage),
    };
  }
  const outcomes = await Promise.allSettled([run(options(0)), run(options(1))]);
  assert.equal(state.inserts, 1);
  assert.equal(state.merges, 2);
  assert.ok(outcomes.some(({ status }) => status === "fulfilled"));
  assert.equal(state.row.status, "COMPLETE");
  assert.equal(state.row.metricsStatus, "SUCCESS");
  assert.equal(state.row.metricsError, null);
  assert.ok(state.row.metricsData.queries.every(({ series }) => series[0].samples[0].value === 1));
  assert.equal(state.row.logsData.value, "logs");
  assert.equal(state.row.tracesData.value, "traces");
});

test("Prometheus retries the one failed query and keeps successful and empty query results", async () => {
  const { state, run } = fixture();
  const seen = [];
  let backendReady = false;
  const collectMetrics = (incident, options) => collectPrometheusMetrics(incident, {
    ...options,
    async fetchImpl(url) {
      const query = url.searchParams.get("query");
      seen.push(query);
      if (query.startsWith("histogram_quantile(0.5,") && !backendReady) {
        return new Response("", { status: 503 });
      }
      const resultType = url.pathname.endsWith("query_range") ? "matrix" : "vector";
      const sample = [capturedAt.getTime() / 1000, "1"];
      const result = query.includes("increase(") ? []
        : [resultType === "matrix" ? { metric: {}, values: [sample] } : { metric: {}, value: sample }];
      return Response.json({ status: "success", data: { resultType, result } });
    },
  });
  await assert.rejects(run({ collectMetrics }), /Retryable context collection failures: metrics/);
  assert.equal(state.row.status, "PARTIAL");
  assert.equal(state.row.metricsStatus, "SUCCESS");
  assert.equal(seen.length, 9);
  backendReady = true;
  assert.equal((await run({ collectMetrics })).status, "COMPLETE");
  assert.equal(seen.length, 10);
  assert.match(seen.at(-1), /^histogram_quantile\(0\.5,/);
  assert.equal(state.row.metricsData.queries.length, 9);
  assert.deepEqual(state.row.metricsData.queries.find(({ name }) => name === "request_volume_by_route_and_status").series, []);
});

test("production collectors persist normalized and correlated evidence through the worker", async () => {
  const { state, run } = fixture();
  const traceID = "7".repeat(32);
  const spanID = "8".repeat(16);
  const timestamp = capturedAt.getTime() - 1_000;
  const result = await run({
    collectMetrics: undefined,
    collectLogs: undefined,
    collectTraces: undefined,
    async fetchImpl(url) {
      if (url.hostname === "loki") {
        return Response.json({ status: "success", data: { resultType: "streams", result: [{
          stream: { service: "payment-service" },
          values: [[String(BigInt(timestamp) * 1_000_000n), JSON.stringify({
            level: "error", message: "Request failed", requestId: "ms16-test", trace_id: traceID, span_id: spanID,
          })]],
        }] } });
      }
      if (url.hostname === "jaeger") {
        return Response.json({ data: [{
          traceID,
          processes: { p1: { serviceName: "payment-service" } },
          spans: [{
            traceID, spanID, processID: "p1", operationName: "GET", startTime: timestamp * 1_000,
            duration: 35, tags: [{ key: "app.request_id", value: "ms16-test" }],
          }],
        }] });
      }
      assert.equal(url.hostname, "prometheus");
      const matrix = url.pathname.endsWith("query_range");
      const sample = [timestamp / 1_000, "1"];
      return Response.json({ status: "success", data: {
        resultType: matrix ? "matrix" : "vector",
        result: [matrix ? { metric: {}, values: [sample] } : { metric: {}, value: sample }],
      } });
    },
  });
  assert.equal(result.status, "COMPLETE");
  assert.equal(state.row.logsData.entries.length, 1);
  const [entry] = state.row.logsData.entries;
  const [span] = state.row.tracesData.traces[0].spans;
  assert.equal(entry.traceId, span.traceId);
  assert.equal(entry.spanId, span.spanId);
  assert.equal(entry.requestId, span.requestId);
  for (const source of ["metrics", "logs", "traces"]) {
    assert.equal(state.row[`${source}Status`], "SUCCESS");
    assert.deepEqual(state.row[`${source}Data`].window, expectedWindow);
  }
});

test("an empty retry keeps previously returned trace evidence and resolves retry eligibility", async () => {
  const { state, run } = fixture();
  const partial = { ...evidence("retained traces"), error: { ...outage, partial: true } };
  await assert.rejects(run({ collectTraces: async () => partial }), /Retryable context collection failures: traces/);
  assert.equal((await run({ collectTraces: async () => empty })).status, "PARTIAL");
  assert.deepEqual(state.row.tracesData, partial.data);
  assert.equal(state.row.tracesStatus, "SUCCESS");
  assert.equal(state.row.tracesError.retryable, false);
  assert.deepEqual(state.log.at(-1).retrySources, []);
});

test("older snapshots retain metrics collected in a different window when legacy placeholders are retried", async () => {
  const { state, run } = fixture();
  await run();
  const metricsData = { source: "prometheus", window: { ...expectedWindow, end: "2026-12-13T12:01:00.000Z" }, queries: [] };
  Object.assign(state.row, {
    status: "PARTIAL",
    metricsData,
    logsStatus: "FAILED",
    logsData: null,
    logsError: { code: "collector_not_implemented" },
    tracesStatus: "FAILED",
    tracesData: null,
    tracesError: { code: "collector_not_implemented" },
  });
  assert.equal((await run()).status, "COMPLETE");
  assert.deepEqual(state.row.metricsData, metricsData);
  assert.equal(state.row.logsStatus, "SUCCESS");
  assert.equal(state.row.tracesStatus, "SUCCESS");
});
