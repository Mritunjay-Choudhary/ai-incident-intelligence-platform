import assert from "node:assert/strict";
import test from "node:test";
import { processingConfig } from "../src/analysis/contracts.js";
import { analyzeTraces } from "../src/analysis/traces.js";

const start = 1_700_000_000_000_000;
const traceId = "a".repeat(32);
const spanId = "1".repeat(16);
const span = {
  traceId, spanId, parentSpanId: null, parentTraceId: null, references: [],
  startTimeUnixMicroseconds: start, durationMicroseconds: 100_000,
  requestId: "request-123", error: false, service: "payment-service",
  operation: "POST /api/payments", attributes: { httpRoute: "/api/payments" },
};
const trace = { traceId, spans: [span], completeness: { complete: true } };

function analyze(traces, overrides, status = "SUCCESS") {
  return analyzeTraces({
    status, data: { source: "jaeger", traces }, config: processingConfig(overrides),
    service: "payment-service", startMs: start / 1000, endMs: start / 1000 + 60_000,
  });
}

test("trace timing uses the observed envelope, retains cross-service relationships and separates errors", () => {
  const child = {
    ...span, spanId: "2".repeat(16), parentSpanId: spanId, parentTraceId: traceId,
    startTimeUnixMicroseconds: start + 50_001, durationMicroseconds: 999_999,
    service: "downstream", error: true,
  };
  const secondId = "b".repeat(32);
  const traces = [
    { ...trace, spans: [child, span] },
    { ...trace, traceId: secondId, spans: [{ ...span, traceId: secondId }] },
  ];
  const original = structuredClone(traces);
  const result = analyze(traces);
  assert.deepEqual(result, analyze(traces));
  assert.deepEqual(traces, original);
  const { summary, findings, observations } = result;
  assert.deepEqual(summary.observedDurationMs, { min: 100, max: 1050, mean: 575, p95: 1050 });
  assert.equal(summary.traceCount, 2);
  assert.equal(summary.spanCount, 3);
  assert.equal(summary.errorTraceCount, 1);
  assert.equal(summary.errorSpanCount, 1);
  assert.equal(summary.incompleteTraceCount, 0);
  assert.equal(summary.slowTraceCount, 1);
  assert.equal(summary.failedExample.parentSpanId, spanId);
  assert.equal(summary.failedExample.requestId, child.requestId);
  assert.equal(summary.slowExample.traceId, traceId);
  assert.equal(observations[0].timeMs, start / 1000 + 50.001);
  assert.equal(observations[0].requestId, child.requestId);
  assert.equal(observations[0].parentTraceId, traceId);
  assert.equal(summary.operations.length, 2);
  assert.equal(summary.operations[0].errorSpanCount, 1);
  assert.equal(summary.operations[1].spanCount, 2);
  assert.equal(summary.operations[1].errorSpanCount, 0);
  assert.equal(summary.operations[1].operation, span.operation);
  assert.deepEqual(findings[0].refs, ["/tracesData/traces/0/spans/1", "/tracesData/traces/0/spans/0"]);
  assert.equal(findings[2].code, "operation_with_errors");
});

test("traces require an in-window service anchor, but retain out-of-window related spans", () => {
  const earlier = { ...span, spanId: "2".repeat(16), startTimeUnixMicroseconds: start - 1 };
  const other = { ...span, service: "dependency" };
  assert.equal(analyze([{ ...trace, spans: [earlier, other] }]).quality.unmatchedTraces, 1);
  const result = analyze([{ ...trace, spans: [earlier, span] }]);
  assert.equal(result.summary.spanCount, 2);
  assert.equal(result.summary.observedDurationMs.max, 100.001);
});

test("incomplete traces retain usable evidence and report missing local parents and duplicates", () => {
  const orphan = { ...span, parentTraceId: traceId, parentSpanId: "2".repeat(16) };
  const result = analyze([
    null, { ...trace, spans: [null, orphan, orphan], completeness: { complete: false, truncated: true } },
    { ...trace, spans: [orphan] },
  ]);
  assert.equal(result.summary.spanCount, 1);
  assert.equal(result.summary.traceCount, 1);
  assert.equal(result.summary.missingParentCount, 1);
  assert.equal(result.summary.incompleteTraceCount, 1);
  assert.equal(result.observations[0].ref, "/tracesData/traces/1/spans/1");
  assert.equal(result.quality.malformed, 2);
  assert.equal(result.quality.duplicates, 3);
  assert.equal(result.quality.truncated, true);
  assert.ok(result.limitations.includes("incomplete_traces"));
});

test("trace processing bounds raw records and operation cardinality independently", () => {
  const spans = Array.from({ length: 500 }, (_, i) => ({
    ...span, spanId: (i + 1).toString(16).padStart(16, "0"), operation: "operation-" + i,
  }));
  const result = analyze([{ ...trace, spans }, trace], { maxSpans: 20, maxGroups: 3, maxTraces: 1 });
  assert.equal(result.summary.spanCount, 20);
  assert.equal(result.summary.operations.length, 3);
  assert.equal(result.quality.ungroupedSpans, 17);
  assert.equal(result.quality.truncated, true);
  assert.equal(result.summary.incompleteTraceCount, 1);
  assert.equal(analyze([{ ...trace, spans: [null, span] }], { maxSpans: 1 }).summary.spanCount, 0);
  assert.equal(analyze([null, trace], { maxTraces: 1 }).summary.spanCount, 0);
});

test("trace analyzer rejects unsafe timings and identifiers and suppresses untrusted attributes", () => {
  const result = analyze([{ ...trace, spans: [
    { ...span, durationMicroseconds: Number.MAX_SAFE_INTEGER },
    { ...span, startTimeUnixMicroseconds: "123" },
    { ...span, traceId: "b".repeat(32) },
    { ...span, spanId: "0".repeat(16) },
    {
      ...span, service: "untrusted-service", operation: "untrusted-command",
      attributes: { httpRoute: "/untrusted", extra: "untrusted" }, requestId: "untrusted text",
      error: true,
    },
    { ...span, spanId: "2".repeat(16) },
  ] }]);
  assert.equal(result.quality.malformed, 4);
  assert.equal(result.observations.length, 2);
  assert.equal(result.observations[0].requestId, null);
  assert.doesNotMatch(JSON.stringify(result), /untrusted/);
});

test("healthy traces have no findings and absent sources do not contribute stale data", () => {
  assert.deepEqual(analyze([trace]).findings, []);
  assert.equal(analyze([trace], { slowTraceMs: 100 }).findings[0].code, "slow_observed_trace");
  for (const status of ["EMPTY", "FAILED"]) {
    const result = analyze([trace], undefined, status);
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.observations, []);
  }
  assert.equal(analyze(null).quality.malformed, 1);
  assert.equal(analyze([{ ...trace, spans: [null] }]).summary.observedDurationMs, null);
});
