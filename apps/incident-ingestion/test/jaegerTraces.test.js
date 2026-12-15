import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { collectJaegerTraces } from "../src/workers/jaegerTracesCollector.js";

const incident = { service: "payment-service" };
const window = {
  start: new Date("2026-12-13T10:55:00.000Z"),
  end: new Date("2026-12-13T12:00:00.000Z"),
};
const start = window.start.getTime() * 1_000;
const end = window.end.getTime() * 1_000;
const traceID = "4bf92f3577b34da6a3ce929d0e0e4736";
const parent = "00f067aa0ba902b7";
const child = "00f067aa0ba902b8";
const linked = "00f067aa0ba902b9";

function span(overrides = {}) {
  return {
    traceID,
    spanID: child,
    operationName: "POST /api/payments",
    startTime: start + 123,
    duration: 2_519,
    processID: "payment",
    tags: [],
    references: [],
    ...overrides,
  };
}

function trace(spans = [span()], overrides = {}) {
  return {
    traceID,
    spans,
    processes: {
      payment: { serviceName: "payment-service", tags: [{ key: "host.name", value: "do-not-store-host" }] },
      gateway: { serviceName: "gateway" },
    },
    ...overrides,
  };
}

function response(data, errors = null) {
  return Response.json({ data, total: 0, limit: 0, offset: 0, errors });
}

function collect(data, options = {}) {
  return collectJaegerTraces(incident, { window, env: {}, fetchImpl: async () => response(data), ...options });
}

test("queries the pinned Jaeger search API using the original window and retains cross-service spans", async () => {
  const backendTrace = trace([
    span({
      references: [
        { refType: "CHILD_OF", traceID, spanID: parent },
        { refType: "FOLLOWS_FROM", traceID: "a2", spanID: linked },
      ],
      tags: [
        { key: "app.request_id", type: "string", value: "req-217" },
        { key: "http.request.method", type: "string", value: "POST" },
        { key: "http.response.status_code", type: "int64", value: 503 },
        { key: "http.route", type: "string", value: "/api/payments" },
        { key: "span.kind", type: "string", value: "server" },
      ],
    }),
    span({ spanID: parent, startTime: start - 900, processID: "gateway", operationName: "dispatch" }),
  ]);
  const result = await collect([], {
    env: { JAEGER_URL: "http://example.test/prefix" },
    fetchImpl: async (url, options) => {
      assert.equal(url.origin, "http://example.test");
      assert.equal(url.pathname, "/prefix/api/traces");
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        service: "payment-service", start: String(start), end: String(end), limit: "50", raw: "true",
      });
      assert.equal(options.redirect, "error");
      return response([backendTrace]);
    },
  });

  assert.equal(result.status, "SUCCESS");
  assert.equal(result.error, null);
  assert.equal(result.data.completeness.complete, true);
  assert.deepEqual(result.data.window, { start: window.start.toISOString(), end: window.end.toISOString() });
  const [gateway, payment] = result.data.traces[0].spans;
  assert.equal(gateway.service, "gateway");
  assert.equal(gateway.spanId, parent);
  assert.equal(payment.traceId, traceID);
  assert.equal(payment.parentSpanId, parent);
  assert.equal(payment.parentTraceId, traceID);
  assert.equal(payment.operation, "POST /api/payments");
  assert.equal(payment.startedAt, "2026-12-13T10:55:00.000123Z");
  assert.equal(payment.startTimeUnixMicroseconds, start + 123);
  assert.equal(payment.durationMicroseconds, 2_519);
  assert.equal(payment.requestId, "req-217");
  assert.equal(payment.error, true);
  assert.deepEqual(payment.attributes, { httpMethod: "POST", httpStatusCode: 503, httpRoute: "/api/payments", spanKind: "server" });
  assert.deepEqual(payment.references[1], { type: "FOLLOWS_FROM", traceId: "a2".padStart(32, "0"), spanId: linked });
});

test("returns EMPTY for successful searches with no traces", async () => {
  const result = await collect([]);
  assert.equal(result.status, "EMPTY");
  assert.equal(result.error, null);
  assert.deepEqual(result.data.traces, []);
  assert.equal(result.data.completeness.complete, true);
});

test("merges duplicate traces and spans deterministically and exposes missing parents", async () => {
  const missing = { refType: "CHILD_OF", traceID, spanID: parent };
  const rows = [
    trace([span({ spanID: child.toUpperCase(), references: [missing, missing] })]),
    trace([span({ references: [missing], tags: [{ key: "app.request_id", value: "richer" }] }), span({
      spanID: linked, startTime: start + 499,
    })]),
  ];
  const result = await collect(rows);
  assert.deepEqual(await collect(rows.toReversed()), result);
  const [normalized] = result.data.traces;
  assert.equal(normalized.spans.length, 2);
  assert.equal(normalized.spans[0].requestId, "richer");
  assert.equal(normalized.spans[0].references.length, 1);
  assert.equal(normalized.spans[0].parentSpanId, parent);
  assert.equal(normalized.completeness.missingParentCount, 1);
  assert.equal(result.data.completeness.complete, false);
  assert.equal(result.error, null);
});

test("limits stored traces and spans while retaining an in-window service anchor", async () => {
  const otherId = "4bf92f3577b34da6a3ce929d0e0e4737";
  const rows = [
    trace([
      span({ spanID: parent, startTime: start - 1, processID: "gateway" }),
      span({ startTime: start + 200, references: [{ refType: "CHILD_OF", traceID, spanID: parent }] }),
      span({ spanID: linked, startTime: start + 299 }),
    ]),
    trace([span({ traceID: otherId })], { traceID: otherId }),
  ];
  const result = await collect([], {
    env: { JAEGER_TRACE_LIMIT: "1", JAEGER_MAX_SPANS_PER_TRACE: "5", JAEGER_MAX_SPANS: "1" },
    fetchImpl: async (url) => {
      assert.equal(url.searchParams.get("limit"), "1");
      return response(rows);
    },
  });
  assert.equal(result.status, "SUCCESS");
  assert.equal(result.error, null);
  assert.equal(result.data.completeness.searchLimitReached, true);
  assert.equal(result.data.completeness.omittedTraceCount, 1);
  const [normalized] = result.data.traces;
  assert.equal(normalized.matchingSpanId, child);
  assert.deepEqual(normalized.spans.map(({ spanId }) => spanId), [child]);
  assert.equal(normalized.completeness.omittedSpanCount, 2);
  assert.equal(normalized.completeness.missingParentCount, 1);
  assert.equal(normalized.completeness.truncated, true);
});

test("enforces the per-trace span cap and keeps the matching span's available parent", async () => {
  const result = await collect([trace([
    span({ spanID: linked, startTime: start - 2, processID: "gateway" }),
    span({ spanID: parent, startTime: start - 1, processID: "gateway" }),
    span({ references: [{ refType: "CHILD_OF", traceID, spanID: parent }] }),
  ])], { env: { JAEGER_MAX_SPANS_PER_TRACE: "2" } });
  const [normalized] = result.data.traces;
  assert.deepEqual(normalized.spans.map(({ spanId }) => spanId), [parent, child]);
  assert.equal(normalized.completeness.omittedSpanCount, 1);
  assert.equal(normalized.completeness.missingParentCount, 0);
});

test("preserves valid spans alongside invalid records and excludes unrelated or out-of-window traces", async () => {
  const otherId = "4bf92f3577b34da6a3ce929d0e0e4737";
  const result = await collect([
    null,
    trace([span(), span({ spanID: linked, startTime: Number.MAX_SAFE_INTEGER + 1 })]),
    trace([span({ traceID: otherId, startTime: end + 1 })], { traceID: otherId }),
  ]);
  assert.equal(result.status, "SUCCESS");
  assert.equal(result.data.traces.length, 1);
  assert.equal(result.data.traces[0].spans.length, 1);
  assert.equal(result.data.completeness.malformedTraceCount, 1);
  assert.equal(result.data.completeness.malformedSpanCount, 1);
  assert.equal(result.data.completeness.unmatchedTraceCount, 1);
  assert.equal(result.error.partial, true);
  assert.equal(result.error.retryable, false);
  const invalid = await collect([trace([span({ processID: "gateway" })])]);
  assert.equal(invalid.status, "FAILED");
  assert.equal(invalid.error.partial, false);
});

test("limits stored attributes and excludes raw URLs, headers, tags, event details, and warnings", async () => {
  const result = await collect([trace([span({
    operationName: "GET /private?token=do-not-store-url",
    tags: [
      { key: "otel.status_code", value: "ERROR" },
      { key: "app.request_id", value: "not-a-safe-request-id=do-not-store-id" },
      { key: "http.url", value: "https://example.test/do-not-store-url" },
      { key: "http.route", value: "/do-not-store-route" },
      { key: "http.request.header.authorization", value: "do-not-store-auth" },
      { key: "db.statement", value: "do-not-store-db" },
    ],
    logs: [{ fields: [{ key: "message", value: "do-not-store-event" }] }],
    warnings: ["do-not-store-warning"],
  })])]);
  assert.doesNotMatch(JSON.stringify(result), /do-not-store/);
  const [normalized] = result.data.traces[0].spans;
  assert.equal(normalized.operation, "GET");
  assert.equal(normalized.requestId, null);
  assert.equal(normalized.error, true);
  assert.deepEqual(normalized.attributes, {});
  assert.equal(result.data.completeness.complete, false);
});

test("handles HTTP failures, malformed response shapes, and retryable errors with partial evidence", async () => {
  const unavailable = await collect([], { fetchImpl: async () => new Response("private-data", { status: 503 }) });
  assert.equal(unavailable.status, "FAILED");
  assert.equal(unavailable.error.code, "http_503");
  assert.equal(unavailable.error.retryable, true);
  assert.doesNotMatch(JSON.stringify(unavailable), /private-data/);

  const badRequest = await collect([], { fetchImpl: async () => new Response(null, { status: 400 }) });
  assert.equal(badRequest.error.retryable, false);
  const malformed = await collect([], { fetchImpl: async () => Response.json({ data: {} }) });
  assert.equal(malformed.error.code, "malformed_jaeger_response");
  assert.equal(malformed.error.retryable, false);
  const malformedJson = await collect([], { fetchImpl: async () => new Response("nope") });
  assert.equal(malformedJson.error.code, "malformed_json");

  const partial = await collect([], {
    fetchImpl: async () => response([trace()], [{ code: 503, msg: "private-data" }]),
  });
  assert.equal(partial.status, "SUCCESS");
  assert.equal(partial.data.completeness.backendErrorCount, 1);
  assert.equal(partial.error.partial, true);
  assert.equal(partial.error.retryable, true);
  assert.doesNotMatch(JSON.stringify(partial), /private-data/);
});

test("enforces timeouts and streaming response-size bounds", async () => {
  const timeout = await collect([], {
    env: { JAEGER_TIMEOUT_MS: "5" },
    fetchImpl: async (_url, { signal }) => {
      await delay(200, undefined, { signal });
      return response([]);
    },
  });
  assert.equal(timeout.error.code, "request_timeout");
  assert.equal(timeout.error.retryable, true);
  const tooLarge = await collect([trace()], { env: { JAEGER_MAX_RESPONSE_BYTES: "128" } });
  assert.equal(tooLarge.error.code, "response_too_large");
  assert.equal(tooLarge.error.retryable, false);
});

test("rejects unsupported services, invalid windows, and unsafe configuration before sending requests", async () => {
  let requests = 0;
  const fetchImpl = async () => { requests += 1; };
  const unsupported = await collectJaegerTraces({ service: "payment-service&limit=1000" }, { window, fetchImpl });
  assert.equal(unsupported.error.code, "unsupported_service");
  const invalidWindow = await collect([], { window: { start: window.end, end: window.start }, fetchImpl });
  assert.equal(invalidWindow.error.code, "invalid_window");
  const invalidConfig = await collect([], { env: { JAEGER_URL: "http://test:private-data@jaeger" }, fetchImpl });
  assert.equal(invalidConfig.error.code, "invalid_configuration");
  assert.doesNotMatch(JSON.stringify(invalidConfig), /private-data/);
  const invalidLimits = await collect([], { env: { JAEGER_TRACE_LIMIT: "0" }, fetchImpl });
  assert.equal(invalidLimits.error.code, "invalid_configuration");
  assert.equal(requests, 0);
});
