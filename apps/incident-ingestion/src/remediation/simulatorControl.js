import { fetchCollectorJson } from "../workers/contextCollector.js";
import { actionFault, EXECUTION_POLICY as policy, executionIdPattern, RemediationError } from "./executionPolicy.js";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const endpoints = Object.freeze({
  local: { simulator: "http://127.0.0.1:5001", prometheus: "http://127.0.0.1:9090" },
  compose: { simulator: "http://payment-service:5001", prometheus: "http://prometheus:9090" },
});

export function simulatorControl(env = process.env, fetchImpl = globalThis.fetch) {
  const profile = env.REMEDIATION_TARGET_PROFILE ?? "local";
  const memoryEnabled = env.INCIDENT_MEMORY_ENABLED === "true";
  if (!Object.hasOwn(endpoints, profile)) throw new RemediationError("INVALID_TARGET_PROFILE");
  const { simulator, prometheus } = endpoints[profile];
  const token = env.PAYMENT_REMEDIATION_TOKEN;
  const request = (url, fetcher = fetchImpl) => fetchCollectorJson(url, {
    fetchImpl: fetcher, timeoutMs: policy.requestTimeoutMs, maxResponseBytes: 8192,
  });

  async function control(action, payload) {
    const fault = actionFault(action);
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
      throw new RemediationError("SIMULATOR_CREDENTIAL_REQUIRED");
    }
    const headers = { authorization: "Bearer " + token };
    if (payload) headers["content-type"] = "application/json";
    const result = await request(simulator + "/api/remediation/faults/" + fault, (url, options) =>
      fetchImpl(url, {
        ...options, method: payload ? "POST" : "GET", headers, body: payload && JSON.stringify(payload),
      }));
    if (result.error) {
      if (result.error.code === "http_409") throw new RemediationError("FAULT_REVISION_CONFLICT");
      if (result.error.code === "http_410") throw new RemediationError("DISPATCH_DEADLINE_EXPIRED");
      throw new RemediationError(result.error.code === "request_timeout" ? "SIMULATOR_TIMEOUT" : "SIMULATOR_UNAVAILABLE");
    }
    const { instanceId, fault: reportedFault, enabled, delayMs, revision, changedAt,
      lastExecutionId, observedAt } = result.body ?? {};
    if (reportedFault !== fault || typeof enabled !== "boolean" ||
        ![instanceId, revision].every((id) => typeof id === "string" && uuid.test(id)) ||
        !Number.isSafeInteger(changedAt) || changedAt <= 0 || !Number.isSafeInteger(observedAt) ||
        changedAt > observedAt || !Number.isInteger(delayMs) ||
        (fault === "latency" && enabled ? delayMs < 1 || delayMs > 5000 : delayMs !== 0) ||
        (lastExecutionId !== null && (typeof lastExecutionId !== "string" || !executionIdPattern.test(lastExecutionId)))) {
      throw new RemediationError("INVALID_SIMULATOR_OBSERVATION");
    }
    return { instanceId, fault, enabled, delayMs, revision, changedAt, lastExecutionId, observedAt };
  }

  async function sample(expression, now) {
    const url = new URL(prometheus + "/api/v1/query");
    url.search = new URLSearchParams({ query: expression, time: String(now / 1000) });
    const { body } = await request(url);
    const { result, resultType } = body?.data ?? {};
    const value = Array.isArray(result) && result.length === 1 ? result[0]?.value : null;
    if (body?.status !== "success" || body.warnings?.length || body.infos?.length || resultType !== "vector" ||
        !Array.isArray(value) || value.length !== 2 || !Number.isFinite(value[0]) ||
        Math.abs(value[0] * 1000 - now) > 1 || typeof value[1] !== "string" ||
        !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value[1])) return null;
    const number = Number(value[1]);
    return Number.isFinite(number) && number >= 0 ? number : null;
  }

  async function observePayments(action, fault, now, after = null) {
    const kind = actionFault(action);
    if (typeof fault.instanceId !== "string" || !uuid.test(fault.instanceId)) {
      throw new RemediationError("INVALID_SIMULATOR_OBSERVATION");
    }
    const window = policy.observationWindowSeconds;
    const windowStart = now - window * 1000;
    if (after !== null && windowStart < after) return { status: "PENDING_WINDOW", at: now, windowStart };

    const target = 'job="payment-service",instance="' + policy.prometheusInstance + '"';
    const payment = target + ',method="POST",route="/api/payments"';
    const marker = `payment_simulator_instance_info{${target},boot_id="${fault.instanceId}"}`;
    const symptom = kind === "error"
      ? `sum(rate(http_requests_total{${payment},status_code=~"5.."}[${window}s])) or on() vector(0)`
      : `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{${payment}}[${window}s])))`;
    const [scrapedAt, up, scrapes, requests, value] = await Promise.all([
      // Read the raw selector's scrape timestamp before filtering on the marker value.
      // timestamp(marker == 1) returns the evaluation timestamp instead.
      sample(`timestamp(${marker}) and (${marker} == 1)`, now),
      sample(`min_over_time(up{${target}}[${window}s])`, now),
      sample(`count_over_time(up{${target}}[${window}s])`, now),
      sample(`sum(increase(http_requests_total{${payment}}[${window}s])) or on() vector(0)`, now),
      sample(symptom, now),
    ]);
    let status = "METRICS_UNAVAILABLE";
    if (scrapedAt !== null && scrapedAt * 1000 <= now && now - scrapedAt * 1000 <= policy.maximumScrapeAgeMs &&
        up === 1 && scrapes >= policy.minimumScrapes && requests !== null) {
      const threshold = kind === "error" ? policy.paymentErrorsPerSecond : policy.paymentP95Seconds;
      if (requests < policy.minimumRequests) status = "INSUFFICIENT_TRAFFIC";
      else if (value !== null) status = value > threshold ? "SYMPTOM_PRESENT" : "SYMPTOM_BELOW_THRESHOLD";
    }
    return { status, at: now, windowStart, scrapedAt: scrapedAt === null ? null : scrapedAt * 1000,
      requests, value, ...(memoryEnabled && { up, scrapes }) };
  }

  return {
    profile, enabled: env.REMEDIATION_EXECUTION_ENABLED === "true",
    memoryEnabled,
    readFault: (action) => control(action),
    disableFault: (row) => control(row.action, {
      enabled: false, expectedRevision: row.faultRevision, expectedInstance: row.simulatorInstance,
      executionId: row.id, validUntil: row.dispatchDeadline.getTime(),
    }),
    observePayments,
  };
}
