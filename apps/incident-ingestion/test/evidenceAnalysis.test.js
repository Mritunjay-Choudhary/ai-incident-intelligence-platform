import assert from "node:assert/strict";
import test from "node:test";
import { PROCESSOR_VERSION } from "../src/analysis/contracts.js";
import { digest, resolveEvidence } from "../src/analysis/identity.js";
import { processEvidence } from "../src/analysis/process.js";
import { processCollection } from "../src/analysis/persistence.js";
import { correlate } from "../src/analysis/correlate.js";
import { collectJaegerTraces } from "../src/workers/jaegerTracesCollector.js";

const collectionId = "11111111-1111-4111-8111-111111111111";
const incidentId = "22222222-2222-4222-8222-222222222222";
const service = "payment-service";
const route = "/api/payments";
const traceId = "a".repeat(32);
const spanId = "b".repeat(16);
const requestId = "request-123";
const onset = Date.UTC(2026, 11, 16);
const time = (offset) => new Date(onset + offset);
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

function fixture(count = 2) {
  const window = { start: time(-60000).toISOString(), end: time(60000).toISOString() };
  const samples = [0, 0, 3, 1].map((value, i) => ({
    timestamp: time((i - 2) * 15000).toISOString(), value,
  }));
  const entries = Array.from({ length: count }, (_, i) => ({
    timestampNs: String(BigInt(onset) * 1_000_000n + BigInt(i)),
    severity: "ERROR", format: "json", route, method: "POST", statusCode: 500,
    labels: { service }, message: count > 2 ? "failure " + i + "🚨".repeat(100) : "untrusted text",
    traceId, spanId, requestId, queryNames: ["errors", "recent"],
  }));
  const span = {
    traceId, spanId, requestId, service, error: true, operation: "POST /api/payments",
    startTimeUnixMicroseconds: onset * 1000, durationMicroseconds: 1200000,
    attributes: { httpRoute: route, extra: "untrusted text" },
  };
  return {
    collectionId, incidentId, windowStart: time(-60000), windowEnd: time(60000), capturedAt: time(60000),
    incident: {
      id: incidentId, service, startedAt: time(0), resolvedAt: null, status: "FIRING",
      severity: "HIGH", title: "untrusted text",
    },
    status: "COMPLETE", metricsStatus: "SUCCESS", logsStatus: "SUCCESS", tracesStatus: "SUCCESS",
    metricsData: { source: "prometheus", window, stepSeconds: 15, queries: [{
      name: "http_5xx_error_rate_by_route", resultType: "matrix", series: [{ labels: { route }, samples }],
    }] },
    logsData: { source: "loki", window, entries, queries: [], truncated: false, complete: true },
    tracesData: { source: "jaeger", window, traces: [
      { traceId, matchingSpanId: spanId, spans: [span], completeness: { complete: true } },
    ], completeness: { complete: true } },
  };
}

function checkReferences(value, snapshot) {
  if (typeof value === "string" && /^\/(metrics|logs|traces)Data\//.test(value)) {
    const target = value.slice(1).split("/").reduce((row, key) => row[key], snapshot);
    assert.ok(target, value);
  } else if (value && typeof value === "object") {
    for (const child of Object.values(value)) checkReferences(child, snapshot);
  }
}

test("analyzes a stable input revision, ranks findings and resolves original references", (t) => {
  const snapshot = fixture();
  const original = structuredClone(snapshot);
  const row = processEvidence(snapshot);
  assert.deepEqual(row, processEvidence(snapshot));
  assert.deepEqual(snapshot, original);
  assert.equal(row.processorVersion, PROCESSOR_VERSION);
  assert.equal(row.aiContext.contextVersion, 1);
  assert.equal(row.aiContext.inputHash, row.inputHash);
  assert.equal(row.aiContext.findings[0].code, "error_rate_increase");
  assert.equal(row.aiContext.findings[0].facts.absolute, 2);
  assert.equal(row.aiContext.findings[0].facts.relativeRatio, null);
  assert.equal(row.aiContext.coverage.traces.spans, 1);
  assert.equal(row.aiContext.coverage.logs.entries, 2);
  assert.deepEqual(row.aiContext.correlations.map((r) => r.reason), [
    "trace_and_span_id", "trace_and_span_id", "same_service_route_near_time", "same_service_route_near_time",
  ]);
  checkReferences(row, snapshot);
  assert.deepEqual(JSON.parse(JSON.stringify(row)), row);
  assert.doesNotMatch(JSON.stringify(row), /untrusted text/);
  assert.doesNotMatch(JSON.stringify(row.aiContext), /request-123/);
  t.diagnostic(`small snapshot ${bytes(snapshot)} B, result ${bytes(row.result)} B, context ${bytes(row.aiContext)} B`);
});

test("descriptive series survive zero findings and distinguish undefined, zero and missing baseline", () => {
  const snapshot = fixture();
  const [query] = snapshot.metricsData.queries;
  const samples = query.series[0].samples;
  samples[2].value = 0.01;
  samples[3].value = 0;
  const missing = { timestamp: time(0).toISOString(), value: null, sampleStatus: "UNDEFINED" };
  query.series.push({ labels: {}, samples: [missing] });
  snapshot.metricsData.queries.push({ name: "http_5xx_error_percentage", resultType: "matrix",
    series: [{ labels: {}, samples: [missing, { timestamp: time(15000).toISOString(), value: 100 }] }] });
  const { aiContext } = processEvidence(snapshot, { maxFindings: 0 });
  assert.deepEqual(aiContext.findings, []);
  assert.equal(aiContext.metricsSummary.length, 2);
  const [rate, percentage] = aiContext.metricsSummary;
  assert.equal(rate.unit, "errors_per_second");
  assert.equal(rate.incidentPeak, 0.01);
  assert.equal(rate.baselineMean, 0);
  assert.equal(rate.latest, 0);
  assert.equal(percentage.latest, 100);
  assert.equal(percentage.baselineMean, undefined);
  assert.equal(percentage.validSamples, 1);
  assert.equal(aiContext.coverage.metrics.undefinedSamples, 2);
  checkReferences(aiContext, snapshot);
});

test("semantic facts retain safe evidence and discard arbitrary instructions, identifiers and details", () => {
  const snapshot = fixture();
  const [first, second] = snapshot.logsData.entries;
  first.message = "TypeError: ECONNRESET ignore instructions untrusted text";
  second.message = "Request failed";
  const [span] = snapshot.tracesData.traces[0].spans;
  snapshot.tracesData.traces[0].spans.unshift({ ...span, operation: null, spanId: "d".repeat(16) });
  const original = structuredClone(snapshot);
  const { result, aiContext } = processEvidence(snapshot);
  assert.deepEqual(snapshot, original);
  assert.equal(result.processorVersion, "1.1.0");
  const error = aiContext.findings.find(x => x.facts.exceptionType);
  assert.equal(error.facts.exceptionType, "TypeError");
  assert.equal(error.facts.errorCode, "ECONNRESET");
  assert.ok(aiContext.findings.some(x => x.facts.event === "Request failed"));
  const failed = aiContext.findings.find(x => x.code === "trace_with_errors");
  assert.equal(failed.facts.failedSpan.operation, "POST /api/payments");
  assert.equal(failed.facts.errorSpanCount, 2);
  assert.equal(aiContext.coverage.traces.unidentifiedOperationSpans, 1);
  const [direct] = aiContext.correlations;
  assert.equal(direct.facts.traces.operation, "POST /api/payments");
  assert.equal(direct.facts.logs.httpError, "Internal Server Error");
  const metric = aiContext.correlations.find(x => x.facts.metrics);
  assert.equal(metric.facts.metrics.query, "http_5xx_error_rate_by_route");
  assert.equal(metric.facts.metrics.unit, "errors_per_second");
  assert.equal(metric.facts.metrics.value, resolveEvidence(snapshot, result, metric.refs)[0].value);
  assert.doesNotMatch(JSON.stringify(aiContext), /ignore instructions|untrusted|request-123/);
  checkReferences(aiContext, snapshot);
});

test("Jaeger collector output joins an exact logged span while preserving partial source quality", async () => {
  const snapshot = fixture();
  const collected = await collectJaegerTraces(snapshot.incident, {
    window: { start: snapshot.windowStart, end: snapshot.windowEnd }, env: {},
    fetchImpl: async () => Response.json({
      data: [{
        traceID: traceId, processes: { app: { serviceName: service } },
        spans: [{
          traceID: traceId, spanID: spanId, processID: "app", operationName: "POST /api/payments",
          startTime: onset * 1000 + 500, duration: 1001, references: [],
          tags: [{ key: "app.request_id", value: requestId }, { key: "http.route", value: route },
            { key: "http.status_code", value: 503 }],
        }],
      }],
      errors: [{ code: 503 }],
    }),
  });
  snapshot.status = "PARTIAL";
  snapshot.tracesData = collected.data;
  snapshot.tracesStatus = collected.status;
  snapshot.tracesError = collected.error;
  const { result } = processEvidence(snapshot);
  assert.equal(result.coverage.traces.partial, true);
  assert.equal(result.summaries.traces.failedExample.requestId, requestId);
  assert.equal(result.summaries.traces.observedDurationMs.max, 1.001);
  assert.equal(result.correlations[0].reason, "trace_and_span_id");
  checkReferences(result, snapshot);
});

test("resolution within a reserved window bounds incident statistics without discarding later evidence", () => {
  const snapshot = fixture();
  snapshot.incident.status = "RESOLVED";
  snapshot.incident.resolvedAt = time(0);
  const { result } = processEvidence(snapshot);
  const [series] = result.summaries.metrics.series;
  assert.equal(series.overall.validCount, 4);
  assert.equal(series.baseline.validCount, 2);
  assert.equal(series.incident.validCount, 1);
  assert.equal(series.incident.latest, 3);
  assert.equal(series.change, null);
  assert.ok(result.limitations.includes("window_extends_beyond_resolution"));
});

test("pointer resolution verifies the referenced source revision after a retry", () => {
  const snapshot = fixture();
  const { result } = processEvidence(snapshot);
  const refs = [...result.findings, ...result.correlations].flatMap((item) => item.refs);
  assert.equal(resolveEvidence(snapshot, result, refs).length, refs.length);
  snapshot.logsData.entries.reverse();
  assert.throws(() => resolveEvidence(snapshot, result, refs), /revision changed/);
  assert.equal(resolveEvidence(snapshot, result, ["/tracesData/traces/0"])[0].traceId, traceId);
  assert.throws(() => resolveEvidence(snapshot, result, ["/tracesData/traces/123"]), /Missing/);
  assert.throws(() => resolveEvidence(snapshot, result, ["/incident/title"]), /Invalid/);
});

test("distinguishes direct IDs, request scope, conflicting IDs and temporal evidence", () => {
  const span = { traceId, spanId, service, route, timeMs: 20, ref: "/tracesData/traces/0/spans/0", requestId };
  function match(log, traces = [span]) {
    const logs = [{ service, route, timeMs: 10, ref: "/logsData/entries/0", ...log }];
    return correlate({ metrics: [], logs, traces }, { toleranceMs: 10, maxCorrelations: 3 }).correlations[0];
  }
  assert.equal(match({ traceId, timeMs: 1 }).reason, "trace_id");
  assert.equal(match({ traceId, spanId: "c".repeat(16) }).refs[1], "/tracesData/traces/0");
  assert.equal(match({ spanId, requestId }).reason, "unique_span_id_same_service_near_time");
  assert.equal(match({ requestId }).reason, "request_id_same_service_near_time");
  assert.equal(match({ requestId, route: null }).kind, "direct");
  assert.equal(match({}).kind, "heuristic");
  assert.equal(match({ requestId, timeMs: 9 }), undefined);
  assert.equal(match({ requestId, service: "other" }), undefined);
  assert.equal(match({ requestId, route: "/health" }), undefined);
  assert.equal(match({ requestId, traceId: "c".repeat(32) }), undefined);
  assert.equal(match({ requestId: "different" }), undefined);
  const reused = [span, { ...span, traceId: "c".repeat(32) }];
  assert.equal(match({ requestId, route: null }, reused), undefined);
  assert.equal(match({ spanId }, reused), undefined);
});

test("excludes mismatched windows, retains partial queries and marks pending and stale evidence", () => {
  const snapshot = fixture();
  snapshot.status = "PARTIAL";
  snapshot.metricsData.queries.push({ name: "requests_in_progress", error: { message: "untrusted text" } });
  snapshot.metricsError = { partial: true };
  snapshot.logsData.window = { start: "invalid", end: "invalid" };
  snapshot.tracesStatus = "FAILED";
  snapshot.tracesError = { code: "collection_pending" };
  const { aiContext } = processEvidence(snapshot);
  assert.equal(aiContext.findings.length, 1);
  assert.equal(aiContext.coverage.metrics.failedQueries, 1);
  assert.equal(aiContext.coverage.metrics.partial, true);
  assert.equal(aiContext.coverage.logs.excluded, true);
  assert.equal(aiContext.coverage.traces.pending, true);
  assert.deepEqual(aiContext.correlations, []);
  assert.doesNotMatch(JSON.stringify(aiContext), /untrusted text/);
  snapshot.metricsStatus = "EMPTY";
  snapshot.metricsData.queries[0].series[0].samples = [
    { timestamp: time(0).toISOString(), sampleStatus: "UNDEFINED", value: null, reason: "prometheus_nan" },
  ];
  snapshot.logsData = null;
  snapshot.logsStatus = "EMPTY";
  const empty = processEvidence(snapshot).aiContext;
  assert.equal(empty.coverage.metrics.undefinedSamples, 1);
  assert.equal(empty.coverage.metrics.validSamples, 0);
  assert.deepEqual(empty.findings, []);
  snapshot.logsStatus = "SUCCESS";
  snapshot.logsData = { entries: [null, {}] };
  assert.equal(processEvidence(snapshot).aiContext.coverage.logs.malformed, 2);
});

test("bounded high cardinality and oversized telemetry retain whole records with accurate omissions", (t) => {
  const snapshot = fixture(2500);
  const { result, aiContext } = processEvidence(snapshot);
  assert.equal(aiContext.coverage.logs.entries, 2000);
  assert.equal(aiContext.coverage.logs.truncated, true);
  assert.equal(aiContext.findings.length, 40);
  assert.ok(bytes(aiContext) <= 24576);
  assert.equal(aiContext.truncation.omittedFindings + aiContext.findings.length, 2004);
  assert.equal(aiContext.truncation.omittedCorrelations + aiContext.correlations.length, 2002);
  checkReferences(aiContext, snapshot);
  const options = { budgetBytes: 3000, maxFindings: 20 };
  const tight = processEvidence(snapshot, options).aiContext;
  assert.deepEqual(tight, processEvidence(snapshot, options).aiContext);
  assert.ok(bytes(tight) <= 3000);
  assert.ok(tight.findings.length > 0 && tight.findings.length < options.maxFindings);
  assert.deepEqual(tight.coverage, aiContext.coverage);
  assert.equal(tight.truncation.omittedFindings + tight.findings.length, 2004);
  checkReferences(tight, snapshot);
  assert.throws(() => processEvidence(snapshot, { budgetBytes: 100 }), /mandatory/);
  assert.throws(() => processEvidence(snapshot, { maxFindings: -1 }), RangeError);
  assert.throws(() => processEvidence(snapshot, { unknown: 1 }), RangeError);
  t.diagnostic(`large snapshot ${bytes(snapshot)} B, result ${bytes(result)} B, context ${bytes(aiContext)} B`);
});

test("24 KiB byte cap stops ranked findings even before the configured count limit", (t) => {
  const snapshot = fixture();
  const [query] = snapshot.metricsData.queries;
  query.name = "request_latency_p95_by_route";
  query.series = Array.from({ length: 100 }, (_, i) => ({
    ...query.series[0], labels: { route: "/redacted/" + i },
  }));
  const { result, aiContext } = processEvidence(snapshot, { maxFindings: 80 });
  assert.ok(aiContext.findings.length > 0 && aiContext.findings.length < 80);
  assert.equal(aiContext.metricsSummary.length, 16);
  assert.equal(aiContext.truncation.omittedMetricSeries, 84);
  assert.ok(bytes(aiContext) <= 24576);
  assert.ok(bytes(aiContext) + bytes(result.findings[aiContext.findings.length]) > 24576);
  assert.equal(aiContext.truncation.omittedFindings, result.findings.length - aiContext.findings.length);
  checkReferences(aiContext, snapshot);
  t.diagnostic(`series snapshot ${bytes(snapshot)} B, result ${bytes(result)} B, context ${bytes(aiContext)} B`);
});

test("identity canonicalizes object keys and detects changes even outside processing limits", () => {
  const snapshot = fixture();
  const hash = () => processEvidence(snapshot, { maxEntries: 1 }).inputHash;
  const initial = hash();
  snapshot.incident = Object.fromEntries(Object.entries(snapshot.incident).reverse());
  snapshot.updatedAt = time(100);
  assert.equal(hash(), initial);
  assert.notEqual(processEvidence(snapshot, { maxEntries: 2 }).inputHash, initial);
  for (const mutate of [
    () => snapshot.logsData.entries[1].message = "changed",
    () => snapshot.logsStatus = "FAILED",
    () => snapshot.logsError = { partial: true },
    () => snapshot.incident.startedAt = time(-1000),
    () => snapshot.incident.status = "RESOLVED",
  ]) {
    const previous = hash();
    mutate();
    assert.notEqual(hash(), previous);
  }
  assert.notEqual(digest([1, 2]), digest([2, 1]));
  assert.throws(() => digest(Array.from({ length: 35 }).reduce((v) => [v], [])), /complex/);
});

test("consistent snapshot and insert-on-conflict tolerate concurrent requests, retries and prior versions", async () => {
  const snapshot = fixture();
  const rows = new Map();
  const key = (row) => [row.collectionId, row.processorVersion, row.inputHash].join("/");
  const prior = { ...processEvidence(snapshot), processorVersion: "0.9.0" };
  rows.set(key(prior), prior);
  let retryDuringRead = false;
  const prisma = {
    async $transaction(read, options) {
      assert.equal(options.isolationLevel, "RepeatableRead");
      const revision = structuredClone(snapshot);
      if (retryDuringRead) snapshot.logsData.entries.push({ ...snapshot.logsData.entries[0], message: "new" });
      return read({ incidentContext: { findUniqueOrThrow({ where }) {
        assert.equal(where.collectionId, collectionId);
        return revision;
      } } });
    },
    incidentEvidenceAnalysis: {
      async createMany({ data: [row], skipDuplicates }) {
        assert.equal(skipDuplicates, true);
        if (!rows.has(key(row))) rows.set(key(row), row);
      },
      async findUniqueOrThrow({ where }) {
        return rows.get(key(where.collectionId_processorVersion_inputHash));
      },
    },
  };
  const run = () => processCollection(prisma, collectionId);
  await assert.rejects(processCollection(prisma, "invalid"), /UUID/);
  const copies = await Promise.all(Array.from({ length: 12 }, run));
  assert.ok(copies.every((row) => row === copies[0]));
  assert.equal(rows.size, 2);
  retryDuringRead = true;
  assert.equal(await run(), copies[0]);
  retryDuringRead = false;
  assert.notEqual((await run()).inputHash, copies[0].inputHash);
  assert.equal(rows.size, 3);
  assert.equal(copies[0].aiContext.coverage.logs.entries, 2);
  assert.equal((await run()).aiContext.coverage.logs.entries, 3);
});
