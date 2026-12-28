import { digest } from "../analysis/identity.js";
import { ACTION_CATALOG, SUPPORTED_SERVICE } from "./catalog.js";
import { buildRemediationPlan } from "./engine.js";
import { validAssessmentSource } from "../rca/memory.js";

const faults = Object.freeze({
  PROPOSE_DISABLE_SIMULATED_ERROR: "error",
  PROPOSE_DISABLE_SIMULATED_LATENCY: "latency",
});

export const EXECUTION_POLICY = Object.freeze({
  version: "1.0.0",
  maximumApprovalMs: 5 * 60_000,
  maximumEvidenceAgeMs: 15 * 60_000,
  maximumCorroborationMs: 30_000,
  dispatchWindowMs: 15_000,
  requestTimeoutMs: 3_000,
  maximumClockSkewMs: 5_000,
  observationWindowSeconds: 60,
  maximumScrapeAgeMs: 30_000,
  minimumScrapes: 3,
  minimumRequests: 5,
  paymentErrorsPerSecond: 0.1,
  paymentP95Seconds: 1,
  prometheusInstance: "payment-service:5001",
});

export const TARGET = SUPPORTED_SERVICE;
export const executionIdPattern = /^[a-f0-9]{64}$/;
export const operatorPattern = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/;

export class RemediationError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function actionFault(action) {
  if (typeof action !== "string" || !Object.hasOwn(faults, action) ||
      ACTION_CATALOG[action].kind !== "CONDITIONAL_CORRECTION") {
    throw new RemediationError("UNSUPPORTED_ACTION");
  }
  return faults[action];
}

export function executionIdentity(row, policy) {
  return {
    planId: row.planId, action: row.action, target: TARGET, policy,
  };
}

export function approvalDigest(row, policy) {
  return digest({
    ...executionIdentity(row, policy), planInputHash: row.planInputHash, profile: row.profile,
    faultRevision: row.faultRevision, simulatorInstance: row.simulatorInstance, expiresAt: row.expiresAt,
  });
}

export function requireBinding(row, profile) {
  actionFault(row.action);
  if (row.target !== TARGET || row.profile !== profile ||
      row.policyVersion !== EXECUTION_POLICY.version ||
      digest(row.policy) !== digest(EXECUTION_POLICY) ||
      row.id !== digest(executionIdentity(row, EXECUTION_POLICY)) ||
      row.approvalDigest !== approvalDigest(row, EXECUTION_POLICY)) {
    throw new RemediationError("APPROVAL_BINDING_CHANGED");
  }
}

export async function currentCandidate(tx, planId, action, now, profile) {
  return validateCandidate(tx, planId, action, now, profile);
}

// Only recovery may refer to a just-resolved incident. Never use this path
// for request, approval, preflight or dispatch.
export async function recoveryCandidate(tx, row, now) {
  return validateCandidate(tx, row.planId, row.action, now, row.profile, row.outcome.receipt?.changedAt);
}

async function validateCandidate(tx, planId, action, now, profile, appliedAt) {
  actionFault(action);
  const plan = await tx.incidentRemediationPlan.findUnique({
    where: { id: planId },
    include: { rootCauseAnalysis: { include: {
      evidenceAnalysis: { include: { context: { include: { incident: true } } } },
    } } },
  });
  if (!plan) throw new RemediationError("PLAN_UNAVAILABLE");
  const { rootCauseAnalysis: rca, configuration } = plan;
  if ((rca.memoryId && !profile) || !await validAssessmentSource(tx, rca, now, profile)) {
    throw new RemediationError("PLAN_NO_LONGER_MATCHES_EVIDENCE");
  }
  const analysis = rca.evidenceAnalysis;
  const snapshot = analysis.context;
  const { incident } = snapshot;
  const resolved = Number.isSafeInteger(appliedAt) && incident.status === "RESOLVED" && incident.resolvedAt !== null &&
    incident.resolvedAt.getTime() <= now && incident.resolvedAt.getTime() >= appliedAt;
  if ((!resolved && (incident.status !== "FIRING" || incident.resolvedAt !== null)) || incident.service !== TARGET) {
    throw new RemediationError("INCIDENT_INELIGIBLE");
  }
  const ages = [configuration?.maxEvidenceAgeMs, configuration?.corroborationWindowMs];
  if (!ages.every((value) => Number.isSafeInteger(value) && value > 0) ||
      ages[0] > EXECUTION_POLICY.maximumEvidenceAgeMs || ages[1] > EXECUTION_POLICY.maximumCorroborationMs) {
    throw new RemediationError("PLAN_POLICY_INELIGIBLE");
  }
  const end = new Date(snapshot.windowEnd).getTime();
  const captured = new Date(snapshot.capturedAt).getTime();
  if (!(end > 0 && captured >= end && captured <= now && now - end < ages[0])) {
    throw new RemediationError("EVIDENCE_STALE_OR_FUTURE");
  }

  const superseded = (table, key, value, original, date) => table.findFirst({
    where: { [key]: value, id: { not: original.id }, [date]: { gte: original[date] } },
    select: { id: true },
  });
  const latestFiring = await tx.alert.findFirst({
    where: { currentStatus: "FIRING", incidents: { some: { incidentId: incident.id } } },
    orderBy: { startsAt: "desc" }, select: { startsAt: true },
  });
  const newer = await Promise.all([
    superseded(tx.incidentContext, "incidentId", incident.id, snapshot, "capturedAt"),
    superseded(tx.incidentEvidenceAnalysis, "collectionId", snapshot.collectionId, analysis, "createdAt"),
    superseded(tx.incidentRootCauseAnalysis, "evidenceAnalysisId", analysis.id, rca, "createdAt"),
    superseded(tx.incidentRemediationPlan, "rootCauseAnalysisId", rca.id, plan, "createdAt"),
  ]);
  if (newer.some(Boolean)) throw new RemediationError("EVIDENCE_OR_PLAN_SUPERSEDED");

  let rebuilt;
  try {
    let firingAt = latestFiring?.startsAt ?? null;
    if (resolved) {
      if (latestFiring) throw new Error();
      snapshot.incident = { ...incident, status: "FIRING", resolvedAt: null };
      firingAt = plan.inputState.incident.latestFiringAlertAt;
    }
    rebuilt = buildRemediationPlan(rca, firingAt, now, configuration);
    if (plan.executionAllowed !== false || rebuilt.inputHash !== plan.inputHash ||
        rebuilt.engineVersion !== plan.engineVersion || rebuilt.policyVersion !== plan.policyVersion ||
        rebuilt.catalogVersion !== plan.catalogVersion || digest(rebuilt.inputState) !== digest(plan.inputState) ||
        digest(rebuilt.result) !== digest(plan.result)) {
      throw new Error();
    }
  } catch {
    throw new RemediationError("PLAN_NO_LONGER_MATCHES_EVIDENCE");
  }
  const recommendation = rebuilt.result.recommendations.find((item) => item.actionType === action);
  const expiresAt = Date.parse(recommendation?.expiresAt);
  if (rebuilt.result.limitations.length || recommendation?.kind !== "CONDITIONAL_CORRECTION" ||
      recommendation.affectedService !== TARGET || !(expiresAt > now)) {
    throw new RemediationError("ACTION_INELIGIBLE");
  }
  return { plan, expiresAt, earliestSignalAt: expiresAt - configuration.maxEvidenceAgeMs };
}
