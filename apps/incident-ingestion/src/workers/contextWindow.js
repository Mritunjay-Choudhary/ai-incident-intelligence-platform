import { positiveInteger } from "./contextCollector.js";

const DEFAULT_BASELINE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_RANGE_MS = 6 * 60 * 60 * 1000;

export function getCollectionWindowConfig(env = process.env) {
  return {
    baselineMs: positiveInteger(env, "PROMETHEUS_BASELINE_MS", DEFAULT_BASELINE_MS),
    maxRangeMs: positiveInteger(env, "PROMETHEUS_MAX_RANGE_MS", DEFAULT_MAX_RANGE_MS),
  };
}

function validDate(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function deriveCollectionWindow(incident, capturedAt, {
  baselineMs = DEFAULT_BASELINE_MS,
  maxRangeMs = DEFAULT_MAX_RANGE_MS,
} = {}) {
  const incidentStart = validDate(incident?.startedAt);
  const isResolved = incident?.status === "RESOLVED" || incident?.status === "CLOSED";
  const end = isResolved ? validDate(incident.resolvedAt) : validDate(capturedAt);
  if (!incidentStart) throw new Error("Incident startedAt is missing or invalid");
  if (!end) {
    throw new Error(isResolved
      ? "Resolved incident resolvedAt timestamp is missing or invalid"
      : "Collection end timestamp is missing or invalid");
  }

  let earliestStart = incidentStart;
  for (const { alert } of incident.alerts ?? []) {
    const alertStart = validDate(alert?.startsAt);
    if (alertStart && alertStart < earliestStart) earliestStart = alertStart;
  }
  const start = new Date(Math.max(earliestStart.getTime() - baselineMs, end.getTime() - maxRangeMs));
  if (!(start < end)) throw new Error("Collection window start must be earlier than its end");
  return { start, end };
}
