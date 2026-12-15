import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { collectLokiLogs, mergeLokiResults } from "../src/workers/lokiLogsCollector.js";

const incident = { service: "payment-service" };
const window = {
  start: new Date("2026-12-13T11:00:00Z"),
  end: new Date("2026-12-13T12:00:00Z"),
};
const startNs = BigInt(window.start.getTime()) * 1_000_000n;
const endNs = BigInt(window.end.getTime()) * 1_000_000n;
const labels = { service: incident.service, container: "project-payment-service-1", stream: "stdout" };
const traceId = "abcdef0123456789abcdef0123456789";
const spanId = "abcdef0123456789";

function line(offset, fields = {}) {
  return [
    (startNs + offset).toString(),
    JSON.stringify({ message: "Request completed", level: "info", ...fields }),
  ];
}

function stream(values, streamLabels = labels) {
  return { stream: streamLabels, values };
}

function response(result = []) {
  return Response.json({ status: "success", data: { resultType: "streams", result } });
}

function isErrorQuery(url) {
  return url.searchParams.get("query").includes("| json");
}

function collect(fetchImpl, options) {
  return collectLokiLogs(incident, { window, env: {}, fetchImpl, ...options });
}

test("Loki queries Alloy's service label and normalizes and deduplicates logs", async () => {
  const requests = [];
  const error = line(123_456_789n, {
    level: "ERROR",
    message: "Request failed",
    timestamp: "2000-01-01T00:00:00Z",
    requestId: "payment-test-1",
    trace_id: traceId.toUpperCase(),
    span_id: spanId,
    method: "POST",
    route: "/api/payments",
    statusCode: 500,
    durationMs: 5.1,
  });
  const newer = line(123_456_790n);
  const result = await collect(async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, "error");
    return isErrorQuery(url)
      ? response([stream([error], { ...labels, log_level: "ERROR", http_status: "500" })])
      : response([stream([error, newer, error])]);
  });
  assert.equal(requests.length, 2);
  for (const url of requests) {
    assert.equal(url.origin, "http://loki:3100");
    assert.equal(url.pathname, "/loki/api/v1/query_range");
    assert.equal(url.searchParams.get("start"), startNs.toString());
    assert.equal(url.searchParams.get("end"), endNs.toString());
    assert.equal(url.searchParams.get("direction"), "backward");
    assert.ok(url.searchParams.get("query").startsWith('{service="payment-service"}'));
    assert.equal(url.searchParams.get("limit"), isErrorQuery(url) ? "200" : "300");
    if (isErrorQuery(url)) {
      assert.match(url.searchParams.get("query"), /log_level="level", http_status="statusCode".*http_status=~"5/);
    }
  }
  assert.equal(result.status, "SUCCESS");
  assert.equal(result.error, null);
  assert.equal(result.data.complete, true);
  assert.equal(result.data.truncated, false);
  assert.equal(result.data.entries.length, 2);
  assert.equal(result.data.entries[0].timestamp, "2026-12-13T11:00:00.123456790Z");
  assert.deepEqual(result.data.entries[1], {
    timestamp: "2026-12-13T11:00:00.123456789Z",
    timestampNs: error[0],
    severity: "ERROR",
    message: "Request failed",
    format: "json",
    requestId: "payment-test-1",
    traceId,
    spanId,
    method: "POST",
    route: "/api/payments",
    statusCode: 500,
    durationMs: 5.1,
    labels,
    queryNames: ["errors", "recent"],
  });
});

test("Loki preserves usable rows while dropping invalid entries and safely handling malformed log JSON", async () => {
  const malformedJson = [(startNs + 10n).toString(), '{"token":"fixture-sensitive-value"'];
  const result = await collect(async (url) => isErrorQuery(url) ? response() : response([
    stream([malformedJson, line(0n), [endNs.toString(), "outside"], [Number(startNs + 1n), "imprecise"]]),
    stream([line(1n)], { ...labels, service: "other-service" }),
    { stream: labels, values: 12 },
  ]));
  assert.equal(result.status, "SUCCESS");
  assert.equal(result.data.entries.length, 2);
  assert.equal(result.data.entries[0].format, "unstructured");
  assert.equal(result.data.entries[0].message, "Unstructured log message omitted");
  assert.equal(result.data.queries[1].unstructuredCount, 1);
  assert.equal(result.data.queries[1].malformedCount, 4);
  assert.equal(result.data.complete, false);
  assert.equal(result.error.partial, true);
  assert.equal(result.error.retryable, false);
  assert.match(result.error.errors[0].code, /^malformed_loki_entries$/);
  assert.doesNotMatch(JSON.stringify(result), /fixture-sensitive-value|other-service|outside|imprecise/);
});

test("Loki keeps only approved fields and redacts sensitive text", async () => {
  const result = await collect(async (url) => isErrorQuery(url) ? response() : response([
    stream([
      line(3n, {
        message: 'password="fixture-password" user@example.test https://example.test/private card=4111111111111111',
        route: "/api/payments?token=fixture-query",
        requestId: "bad request id",
        trace_id: "0".repeat(32),
        authorization: "fixture-authorization",
        errorMessage: "fixture-error-details",
        stack: "fixture-stack",
        arbitrary: { requestBody: "fixture-body-data" },
      }),
      line(1n, { message: "Request failed. Cookie: session=fixture-cookie; uid=fixture-user" }),
      line(2n, { message: "External request returned Bearer fixture-bearer" }),
    ], { ...labels, password: "fixture-label", container: "https://example.test/private" }),
  ]));
  assert.deepEqual(result.data.entries.map(({ message }) => message), [
    "password=[REDACTED] [REDACTED_EMAIL] [REDACTED_URL] card=[REDACTED]",
    "External request returned [REDACTED_AUTH]",
    "Request failed. Cookie: [REDACTED]",
  ]);
  const [entry] = result.data.entries;
  assert.equal(entry.route, null);
  assert.equal(entry.requestId, null);
  assert.equal(entry.traceId, null);
  assert.deepEqual(entry.labels, { ...labels, container: null });
  assert.doesNotMatch(JSON.stringify(result), /fixture-|example[.]test/);
});

test("Loki caps both queries and marks results at or above the server limit as potentially truncated", async () => {
  const result = await collect(async (url) => response([stream(
    isErrorQuery(url) ? [line(3n), line(2n)] : [line(3n), line(2n), line(1n)],
  )]), { env: { LOKI_ERROR_LIMIT: "1", LOKI_RECENT_LIMIT: "3" } });
  assert.equal(result.data.entries.length, 3);
  assert.equal(result.data.truncated, true);
  assert.equal(result.data.complete, false);
  assert.equal(result.error, null);
  assert.deepEqual(result.data.queries.map(({ entryCount, truncated }) => [entryCount, truncated]), [[1, true], [3, true]]);
});

test("Loki distinguishes empty responses from invalid envelopes and transport failures", async () => {
  const empty = await collect(async () => response());
  assert.equal(empty.status, "EMPTY");
  assert.equal(empty.error, null);
  assert.equal(empty.data.complete, true);

  const invalid = await collect(async () => Response.json({ status: "success", data: { resultType: "vector", result: [] } }));
  assert.equal(invalid.status, "FAILED");
  assert.equal(invalid.error.retryable, false);
  assert.equal(invalid.error.partial, false);
  assert.equal(invalid.error.errors[0].code, "malformed_loki_response");

  const failed = await collect(async (url) => new Response("fixture-private-payload", {
    status: isErrorQuery(url) ? 503 : 400,
  }));
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.error.retryable, true);
  assert.deepEqual(failed.error.errors.map(({ code, retryable }) => [code, retryable]), [["http_503", true], ["http_400", false]]);
  assert.doesNotMatch(JSON.stringify(failed), /fixture-private-payload/);
});

test("Loki constrains streamed response bytes and aborts timed-out requests", async () => {
  const oversized = await collect(async () => response([stream([line(1n)])]), {
    env: { LOKI_MAX_RESPONSE_BYTES: "20" },
  });
  assert.equal(oversized.status, "FAILED");
  assert.equal(oversized.error.retryable, false);
  assert.equal(oversized.error.errors[0].code, "response_too_large");

  const timedOut = await collect(async (_url, { signal }) => {
    await delay(1_000, undefined, { signal });
    return response();
  }, { env: { LOKI_TIMEOUT_MS: "5" } });
  assert.equal(timedOut.status, "FAILED");
  assert.equal(timedOut.error.retryable, true);
  assert.equal(timedOut.error.errors[0].code, "request_timeout");
});

test("Loki rejects invalid service, configuration, and collection window before fetching", async () => {
  const fetchImpl = async () => { assert.fail("Validation should precede fetch"); };
  const service = await collectLokiLogs({ service: 'unsupported" | json' }, { window, fetchImpl });
  assert.equal(service.error.code, "unsupported_service");

  const badConfig = await collect(fetchImpl, { env: { LOKI_URL: "http://user:fixture-secret@loki:3100" } });
  assert.equal(badConfig.error.code, "invalid_configuration");
  assert.doesNotMatch(badConfig.error.message, /fixture-secret/);

  const invalid = await collect(fetchImpl, { window: { ...window, end: window.start } });
  assert.equal(invalid.error.code, "invalid_collection_window");
  assert.equal(invalid.error.retryable, false);
});

test("Loki retries only retryable queries and preserves successful and empty query units", async () => {
  const partial = await collect(async (url) => isErrorQuery(url)
    ? response([stream([line(2n)])])
    : new Response(null, { status: 503 }));
  assert.equal(partial.status, "SUCCESS");
  assert.equal(partial.error.partial, true);
  const result = await collect(async (url) => {
    assert.equal(isErrorQuery(url), false);
    return response();
  }, { previous: partial });
  assert.equal(result.status, "SUCCESS");
  assert.equal(result.error, null);
  assert.equal(result.data.entries[0].timestampNs, line(2n)[0]);
  assert.equal(result.data.queries[1].entryCount, 0);

  const duplicate = await collect(async () => { assert.fail("No query should repeat"); }, { previous: result });
  assert.deepEqual(duplicate, result);
});

test("merging concurrent Loki outcomes combines independently successful queries", async () => {
  const errors = await collect(async (url) => isErrorQuery(url)
    ? response([stream([line(2n)])])
    : new Response(null, { status: 503 }));
  const recent = await collect(async (url) => isErrorQuery(url)
    ? new Response(null, { status: 503 })
    : response([stream([line(2n), line(1n)])]));

  const merged = mergeLokiResults(errors, recent);
  assert.deepEqual(merged, mergeLokiResults(recent, errors));
  assert.equal(merged.status, "SUCCESS");
  assert.equal(merged.error, null);
  assert.equal(merged.data.complete, true);
  assert.equal(merged.data.entries.length, 2);
  assert.deepEqual(merged.data.entries[0].queryNames, ["errors", "recent"]);
});
