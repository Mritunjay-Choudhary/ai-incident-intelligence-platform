import { randomUUID } from "node:crypto";

const service = "payment-service";
const route = "/api/payments";

// Independently authored telemetry. Labels come from the scenario, before
// analysis or retrieval. No historical record or embedding document is read.
function observation(index, { errors, p95, up, status, method = "POST", durationMs, second = 9 }) {
  const onset = Date.UTC(2026, 11, 21, index);
  const time = offset => new Date(onset + 1000 * offset).toISOString();
  const window = { start: time(-75), end: time(75) };
  const queries = [];
  function series(name, values) {
    const samples = values.map((value, i) => ({ value, timestamp: time([-40, -20, 5, 25][i]) }));
    queries.push({ name, resultType: "matrix", series: [{ labels: { route }, samples }] });
  }
  if (errors) series("http_5xx_error_rate_by_route", errors);
  if (p95) series("request_latency_p95_by_route", p95);
  if (up !== undefined) queries.push({
    name: "prometheus_target_health", resultType: "vector",
    series: [{ labels: {}, samples: [{ value: up, timestamp: window.end }] }],
  });
  const entries = status ? [{
    timestampNs: String(BigInt(onset + second * 1000) * 1_000_000n),
    severity: "ERROR", format: "json", method, route, statusCode: status,
    labels: { service }, message: "Gateway response " + status,
  }] : [];
  const traceId = (index + 1).toString(16).padStart(32, "0");
  const traces = durationMs ? [{
    traceId, completeness: { complete: true },
    spans: [{
      traceId, spanId: traceId.slice(-16), service, operation: method + " " + route,
      error: false, attributes: { httpRoute: route },
      startTimeUnixMicroseconds: (onset + second * 1000) * 1000, durationMicroseconds: durationMs * 1000,
    }],
  }] : [];
  const incidentId = randomUUID();
  return {
    incidentId, collectionId: randomUUID(),
    incident: { id: incidentId, service, severity: "HIGH", status: "FIRING", startedAt: time(0), resolvedAt: null },
    windowStart: window.start, windowEnd: window.end, capturedAt: time(78), status: "COMPLETE",
    metricsStatus: queries.length ? "SUCCESS" : "EMPTY", metricsData: { source: "prometheus", window, queries },
    logsStatus: entries.length ? "SUCCESS" : "EMPTY", logsData: { source: "loki", window, entries },
    tracesStatus: traces.length ? "SUCCESS" : "EMPTY", tracesData: { source: "jaeger", window, traces },
  };
}

export function memoryCases() {
  const cases = [];
  function add(id, group, evidence, expected, kind, description) {
    cases.push({ id, group, snapshot: observation(cases.length, evidence), expected, kind, description });
  }
  add("gateway-burst", "positive", { errors: [0, 0, 4.5, 3.1], status: 502 }, "EXACT_MATCH", "error");
  add("unavailable-burst", "positive", { errors: [0.01, 0.02, 1.3, 2.8], status: 503, second: 22 },
    "EXACT_MATCH", "error");
  add("slow-tail", "positive", { p95: [0.2, 0.3, 2.4, 1.9], durationMs: 2350 }, "EXACT_MATCH", "latency");
  add("growing-tail", "positive", { p95: [0.22, 0.18, 1.7, 3.2], durationMs: 3275, second: 26 },
    "EXACT_MATCH", "latency");

  const reject = (id, group, evidence, description) => add(id, group, evidence, "NO_MATCH", undefined, description);
  reject("flat-rate", "negative", { errors: [0, 0, 0, 0], up: 1 }, "Checkout has server failures");
  reject("fast-trace", "negative", { durationMs: 82 }, "Order submission is extremely slow");
  reject("target-down", "negative", { up: 0, status: 503 }, "Transactions are returning HTTP 503");
  reject("wrong-method", "negative", { status: 502, method: "GET" }, "Server errors on checkout");
  reject("pre-incident", "negative", { durationMs: 2900, second: -14 }, "A slow checkout was reported");
  reject("no-observations", "negative", {}, "Payments are returning internal server errors");

  reject("mixed-signals", "ambiguous", { errors: [0, 0, 2, 1.9], status: 500, durationMs: 2160 });
  reject("zero-versus-log", "ambiguous", { errors: [0, 0, 0, 0], status: 503 });
  reject("wrong-error-hint", "ambiguous", { durationMs: 3020 }, "Checkout reports HTTP 500 server errors");
  reject("wrong-latency-hint", "ambiguous", { status: 503 }, "Payment latency is high and checkout is slow");
  // A fingerprint without timely independent confirmation supports comparison only.
  add("late-log", "ambiguous", { errors: [0, 0, 3.2, 2.5], status: 504, second: 66 }, "SIMILAR_MATCH", "error");
  add("isolated-p95", "ambiguous", { p95: [0.09, 0.13, 3.3, 2.8] }, "SIMILAR_MATCH", "latency");

  // Single-source observations provide no deterministic metric fingerprint.
  const paraphrase = (id, evidence, kind, description) => add(id, "paraphrase", evidence, "SIMILAR_MATCH", kind, description);
  paraphrase("orders-abort", { status: 500 }, "error", "Order submission fails with an internal server problem");
  paraphrase("gateway-rejection", { status: 502, second: 16 }, "error", "Bad gateway when customers try to pay");
  paraphrase("unavailable", { status: 503, second: 20 }, "error", "The checkout service is unavailable for purchases");
  paraphrase("backend-fault", { status: 500, second: 32 }, "error", "The server cannot process card payments");
  paraphrase("confirmation-wait", { durationMs: 2190 }, "latency", "Customers wait ages for payment confirmation");
  paraphrase("long-requests", { durationMs: 3150, second: 12 }, "latency", "Card requests take much longer than normal");
  paraphrase("checkout-lag", { durationMs: 1750, second: 21 }, "latency", "Shoppers notice lag at checkout");
  paraphrase("sluggish", { durationMs: 4200, second: 38 }, "latency", "Purchases complete but payment processing is sluggish");
  return cases;
}
