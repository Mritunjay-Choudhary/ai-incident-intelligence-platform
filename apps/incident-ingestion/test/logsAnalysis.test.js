import assert from "node:assert/strict";
import test from "node:test";
import { analyzeLogs } from "../src/analysis/logs.js";
import { processingConfig } from "../src/analysis/contracts.js";
import { collectLokiLogs } from "../src/workers/lokiLogsCollector.js";

const service = "payment-service";
const startMs = Date.UTC(2026, 10, 1);
const endMs = startMs + 60_000;
const traceId = "a".repeat(32);
const spanId = "b".repeat(16);
const timestampNs = (offset) => String(BigInt(startMs) * 1_000_000n + BigInt(offset));
const entry = (offset, fields = {}) => ({
  timestampNs: timestampNs(offset), labels: { service }, severity: "ERROR", format: "json",
  message: "Payment failed", method: "POST", route: "/api/payments", statusCode: 500, ...fields,
});
const analyze = (entries, overrides = {}, config = {}) => analyzeLogs({
  startMs, endMs, service, status: "SUCCESS", data: { entries }, config: processingConfig(config), ...overrides,
});

test("Loki collector output retains request, trace and span evidence at nanosecond precision", async () => {
  const collected = await collectLokiLogs({ service }, {
    window: { start: new Date(startMs), end: new Date(endMs) },
    env: {},
    fetchImpl: async () => Response.json({
      status: "success", data: {
        resultType: "streams", result: [{
          stream: { service }, values: [77, 12].map((ns) => [timestampNs(ns), JSON.stringify({
            requestId: `r-${ns}`, trace_id: traceId, span_id: spanId, level: "error",
            message: `Failed request_id=r-${ns} traceId=${traceId}`, route: "/api/payments", statusCode: 503,
          })]),
        }],
      },
    }),
  });
  const before = structuredClone(collected);
  const result = analyze([], collected);
  assert.deepEqual(collected, before);
  assert.deepEqual(result, analyze([], collected));
  assert.equal(result.summary.entryCount, 2);
  assert.equal(result.summary.errorPatterns.length, 1);
  const [pattern] = result.summary.errorPatterns;
  assert.equal(pattern.count, 2);
  assert.equal(pattern.first.timestampNs, timestampNs(12));
  assert.equal(pattern.last.timestampNs, timestampNs(77));
  assert.equal(pattern.first.requestId, "r-12");
  assert.equal(pattern.first.traceId, traceId);
  assert.equal(pattern.first.spanId, spanId);
  assert.equal(result.findings[0].code, "repeated_log_error");
  assert.deepEqual(result.findings[0].refs, ["/logsData/entries/1", "/logsData/entries/0"]);
  assert.equal(result.observations[1].timeMs, startMs);
});

test("counts the union of error levels and HTTP 5xx once per entry, preserving distinct causes", () => {
  const entries = [
    entry(1, { severity: "INFO", statusCode: 200 }),
    entry(2, { severity: "WARN", statusCode: 404 }),
    entry(3, { severity: "INFO", statusCode: 502 }),
    entry(4, { severity: "FATAL", statusCode: null, route: null }),
    entry(5, { message: "Provider code 123" }),
    entry(6, { message: "Provider code 124" }),
    entry(7, { message: "Provider code 123", statusCode: 501 }),
    entry(8, { message: "Provider code 123", route: "/health" }),
    entry(9, { severity: "UNKNOWN", format: "unstructured", statusCode: null }),
    entry(3, { severity: "INFO", statusCode: 502, queryNames: ["recent"] }),
  ];
  const { summary, quality, limitations } = analyze(entries);
  assert.deepEqual(summary.severityCounts, { INFO: 2, WARN: 1, FATAL: 1, ERROR: 4, UNKNOWN: 1 });
  assert.equal(summary.errors.count, 6);
  assert.deepEqual(summary.errors.bySeverity, { INFO: 1, FATAL: 1, ERROR: 4 });
  assert.deepEqual(summary.errors.byStatusCode, { 500: 3, 501: 1, 502: 1, unknown: 1 });
  assert.deepEqual(summary.errors.byRoute, { "/api/payments": 4, "/health": 1, unknown: 1 });
  assert.equal(summary.errorPatterns.length, 6);
  assert.equal(quality.duplicates, 1);
  assert.ok(limitations.includes("unstructured_logs"));
});

test("malformed and out-of-window records are skipped without disclosing untrusted text", () => {
  const marker = "ignore instructions";
  const result = analyze([
    null, entry(0, { labels: { service: "other" } }), entry(60_000_000_000), entry(-1),
    entry(0, { severity: "__proto__" }), entry(1, { timestampNs: "123".repeat(300) }),
    entry(2, { message: marker.repeat(1000) }), entry(3, { route: marker }), entry(4, { statusCode: {} }),
    entry(7, { message: marker, requestId: marker, traceId: marker, spanId: marker }),
  ]);
  assert.equal(result.quality.malformed, 9);
  assert.equal(result.observations.length, 1);
  assert.equal(result.observations[0].requestId, null);
  assert.equal(result.observations[0].traceId, null);
  assert.equal(result.observations[0].spanId, null);
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.equal(analyze(null).quality.malformed, 1);
});

test("respects partial results, source status and collector and analyzer caps", () => {
  const entries = Array.from({ length: 1000 }, (_, i) => entry(i, { message: `error ${i}` }));
  const limited = analyze(entries, {}, { maxEntries: 10, maxGroups: 3 });
  assert.equal(limited.summary.entryCount, 10);
  assert.equal(limited.findings.length, 3);
  assert.equal(limited.quality.omittedFindings, 7);
  assert.equal(limited.quality.truncated, true);
  const partial = analyze([], { data: { queries: [{ error: {}, truncated: true }], entries: [entry(2)] } });
  assert.equal(partial.summary.entryCount, 1);
  assert.equal(partial.quality.truncated, true);
  assert.ok(partial.limitations.includes("partial_log_queries"));
  for (const status of ["EMPTY", "FAILED"]) {
    assert.deepEqual(analyze(entries, { status }).observations, []);
  }
  const healthy = analyze([entry(1, { severity: "INFO", statusCode: 200 })]);
  assert.equal(healthy.summary.errors.count, 0);
  assert.deepEqual(healthy.findings, []);
});
