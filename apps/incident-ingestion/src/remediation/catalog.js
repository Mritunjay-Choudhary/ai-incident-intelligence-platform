export const ENGINE_VERSION = "1.1.0";
export const POLICY_VERSION = "1.0.0";
export const CATALOG_VERSION = "1.0.0";
export const SUPPORTED_SERVICE = "payment-service";

/**
 * @typedef {object} Action
 * @property {"INVESTIGATION" | "CONDITIONAL_CORRECTION"} kind
 * @property {"LOW" | "MODERATE"} risk
 * @property {number} basePriority
 * @property {string} rationale
 * @property {string[]} prerequisites
 * @property {string} expectedOutcome
 * @property {string[]} validationCriteria
 */

const simulatorReview = [
  "Confirm the current firing incident, the exact isolated simulator instance and the matching live symptom.",
  "Independently confirm the fault is enabled, explains the symptom and was intended to be off at this point.",
  "Record the current fault settings and obtain approval from the simulator owner before any manual change.",
];

/** @satisfies {Record<string, Action>} */
export const ACTION_CATALOG = {
  INVESTIGATE_HTTP_ERRORS: {
    kind: "INVESTIGATION", risk: "LOW", basePriority: 78,
    rationale: "The linked evidence contains an aggregate 5xx increase or individual HTTP 5xx observations.",
    prerequisites: ["Use read-only telemetry access and compare matching routes and time ranges."],
    expectedOutcome: "Establish the scope of the observed HTTP failures.",
    validationCriteria: ["Compare 5xx rates, traffic volume and representative request records on matching scopes."],
  },
  INVESTIGATE_LATENCY: {
    kind: "INVESTIGATION", risk: "LOW", basePriority: 72,
    rationale: "The linked evidence contains a latency increase or a slow observed trace.",
    prerequisites: ["Use read-only telemetry access and compare the same route and workload."],
    expectedOutcome: "Separate sampled percentile changes from individual slow requests.",
    validationCriteria: ["Compare comparable latency windows, request counts and complete representative traces."],
  },
  CHECK_TARGET_REACHABILITY: {
    kind: "INVESTIGATION", risk: "LOW", basePriority: 84,
    rationale: "Prometheus recorded a failed scrape. Service availability requires an independent check.",
    prerequisites: ["Identify the configured scrape target and use read-only health and readiness checks."],
    expectedOutcome: "Distinguish scrape-path failure from service unavailability.",
    validationCriteria: ["Compare current target status with independent service readiness and request observations."],
  },
  RECONCILE_TELEMETRY: {
    kind: "INVESTIGATION", risk: "LOW", basePriority: 90,
    rationale: "Linked readings differ across overlapping scopes or scrape targets.",
    prerequisites: ["Identify the exact time bounds, route, aggregation and target labels for each reference."],
    expectedOutcome: "Determine whether the readings can be compared directly.",
    validationCriteria: ["Account for scope and sampling differences before proposing any corrective action."],
  },
  VERIFY_EVIDENCE_COVERAGE: {
    kind: "INVESTIGATION", risk: "LOW", basePriority: 68,
    rationale: "The linked analysis has missing, limited, historical or superseded evidence, or lacks a supported symptom.",
    prerequisites: ["Use authorized, read-only access to the current incident and collection records."],
    expectedOutcome: "Identify which current observations are needed for assessment.",
    validationCriteria: ["Confirm current incident state and verify the relevant source status, window and revision."],
  },
  REVIEW_NORMAL_READINGS: {
    kind: "INVESTIGATION", risk: "LOW", basePriority: 30,
    rationale: "Sampled target or error readings are normal within their recorded scope.",
    prerequisites: ["Compare the cited readings with the current alert window using read-only access."],
    expectedOutcome: "Check whether the samples agree with the current alert state.",
    validationCriteria: ["Check for fresh deviations and verify coverage before assessing recovery."],
  },
  PROPOSE_DISABLE_SIMULATED_ERROR: {
    kind: "CONDITIONAL_CORRECTION", risk: "MODERATE", basePriority: 76,
    rationale: "Same-route payment error observations agree across sources. Review whether an enabled simulator error fault explains them.",
    prerequisites: simulatorReview,
    expectedOutcome: "If the injected error is confirmed, restoring the intended fault setting should reduce payment failures.",
    validationCriteria: ["Verify the intended fault setting and compare fresh 5xx rate and comparable payment outcomes."],
  },
  PROPOSE_DISABLE_SIMULATED_LATENCY: {
    kind: "CONDITIONAL_CORRECTION", risk: "MODERATE", basePriority: 74,
    rationale: "A payment P95 increase coincides with a slow payment span. Review whether an enabled simulator latency fault explains them.",
    prerequisites: simulatorReview,
    expectedOutcome: "If injected delay is confirmed, restoring the intended fault setting should reduce payment latency.",
    validationCriteria: ["Verify the intended fault setting and compare fresh P95 and request timings at similar load."],
  },
};

/** @typedef {keyof typeof ACTION_CATALOG} ActionType */

for (const action of Object.values(ACTION_CATALOG)) {
  Object.freeze(action.prerequisites);
  Object.freeze(action.validationCriteria);
  Object.freeze(action);
}
Object.freeze(ACTION_CATALOG);

const defaults = {
  maxEvidenceAgeMs: 15 * 60_000,
  corroborationWindowMs: 30_000,
  maxRecommendations: 5,
};
const ceilings = { maxEvidenceAgeMs: 30 * 60_000, corroborationWindowMs: 60_000, maxRecommendations: 8 };

export function remediationConfiguration(overrides = {}) {
  const configuration = { ...defaults };
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(defaults, key) || !Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) {
      throw new RangeError("Invalid remediation configuration");
    }
    configuration[key] = value;
  }
  return configuration;
}
