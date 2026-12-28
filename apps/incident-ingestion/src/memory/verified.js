import { randomUUID } from "node:crypto";
import { digest } from "../analysis/identity.js";
import { ACTION_CATALOG, CATALOG_VERSION, SUPPORTED_SERVICE } from "../remediation/catalog.js";
import {
  actionFault, EXECUTION_POLICY as policy, recoveryCandidate, RemediationError, requireBinding,
} from "../remediation/executionPolicy.js";

const schemaVersion = 1;
const fingerprintVersion = 1;
export const embeddingVersion = 1;

// Apply before using a memory, even when an embedding is already available.
export function compatibleMemory(profile) {
  if (!["local", "compose"].includes(profile)) throw new TypeError("Invalid memory profile");
  return {
    schemaVersion, fingerprintVersion, profile, service: SUPPORTED_SERVICE,
    catalogVersion: CATALOG_VERSION, policyVersion: policy.version, invalidation: null,
  };
}

export function observation(sample, threshold, before) {
  if (sample?.status !== (before ? "SYMPTOM_PRESENT" : "SYMPTOM_BELOW_THRESHOLD")) return null;
  const { at, windowStart, scrapedAt, up, scrapes, requests, value } = sample;
  if (!Number.isSafeInteger(at) || windowStart !== at - policy.observationWindowSeconds * 1000 ||
      !Number.isFinite(scrapedAt) || scrapedAt > at || at - scrapedAt > policy.maximumScrapeAgeMs ||
      up !== 1 || !Number.isSafeInteger(scrapes) || scrapes < policy.minimumScrapes ||
      !Number.isFinite(requests) || requests < policy.minimumRequests ||
      !Number.isFinite(value) || value < 0 || (value > threshold) !== before) return null;
  return { at, windowStart, scrapedAt, up, scrapes, requests, value };
}

export function symptomIdentity(kind) {
  const symptoms = {
    method: "POST", route: "/api/payments", metric: kind === "error" ? "5xx_per_second" : "p95_seconds",
    direction: "above_threshold", threshold: kind === "error" ? policy.paymentErrorsPerSecond : policy.paymentP95Seconds,
  };
  return { symptoms, fingerprint: digest({ fingerprintVersion, service: SUPPORTED_SERVICE, symptoms }) };
}

// Called only with the persisted transition and its append-only event, inside move().
export async function recordVerifiedMemory(tx, row, event, profile) {
  const { outcome, preAction, action } = row;
  if (row.state !== "APPLIED" || outcome?.application !== "CONFIRMED" ||
      outcome.faultVerification !== "DISABLED" || outcome.recovery?.status !== "SYMPTOM_BELOW_THRESHOLD" ||
      !row.approvedBy || row.approvedBy.toLowerCase() === row.requestedBy.toLowerCase() ||
      !row.dispatchDeadline || !["local", "compose"].includes(profile) ||
      event.executionId !== row.id || !["APPLIED", "RECONCILED"].includes(event.type)) return;

  const now = event.at.getTime();
  let plan, kind;
  try {
    requireBinding(row, profile);
    kind = actionFault(action);
    ({ plan } = await recoveryCandidate(tx, row, now));
  } catch (error) {
    if (error instanceof RemediationError) return;
    throw error;
  }
  const fault = outcome.receipt;
  const original = preAction?.fault;
  if (plan.inputHash !== row.planInputHash || original?.enabled !== true || original.fault !== kind ||
      original.instanceId !== row.simulatorInstance || original.revision !== row.faultRevision ||
      fault?.enabled !== false || fault.fault !== kind || fault.instanceId !== row.simulatorInstance ||
      fault.lastExecutionId !== row.id || fault.revision === row.faultRevision ||
      ![fault.changedAt, original.observedAt, fault.observedAt].every(Number.isSafeInteger) ||
      fault.changedAt < original.observedAt || fault.changedAt >= row.dispatchDeadline.getTime() ||
      digest(fault) !== digest(outcome.postFault) || digest(event.details) !== digest(outcome)) return;

  const { symptoms, fingerprint } = symptomIdentity(kind);
  const { threshold } = symptoms;
  const before = observation(preAction.payments, threshold, true);
  const after = observation(outcome.recovery, threshold, false);
  if (!before || !after || before.at < row.approvedAt.getTime() ||
      before.at > fault.changedAt + policy.maximumClockSkewMs ||
      after.windowStart < fault.changedAt + policy.maximumClockSkewMs ||
      Math.abs(after.at - fault.observedAt) > policy.maximumClockSkewMs ||
      after.at > now || now - after.at > policy.maximumScrapeAgeMs) return;

  const rca = plan.rootCauseAnalysis;
  const analysis = rca.evidenceAnalysis;
  const recommendation = plan.result.recommendations.find(item => item.actionType === action);
  const sources = [...new Set(recommendation.evidenceReferences.map(ref => ref.source))].sort();
  // Keep model prose, telemetry bodies, labels, actor names and arbitrary JSON out of the projection.
  const content = {
    schemaVersion, fingerprintVersion, service: SUPPORTED_SERVICE, profile, action,
    catalogVersion: CATALOG_VERSION, policyVersion: policy.version, symptoms,
    findings: { assessment: "SUPPORTED", causalStatus: "UNCONFIRMED", sources, before },
    procedure: { action, requiresApproval: true, validation: ACTION_CATALOG[action].validationCriteria },
    recovery: { status: "SYMPTOM_BELOW_THRESHOLD", application: "CONFIRMED", changedAt: fault.changedAt, after },
  };
  const contentHash = digest(content);
  const memoryId = randomUUID();
  const { count } = await tx.incidentMemory.createMany({
    data: [{
      id: memoryId, ...content, contentHash, fingerprint, verifiedAt: event.at, recoveryEventId: event.id,
      incidentId: analysis.context.incidentId, collectionId: analysis.collectionId,
      evidenceAnalysisId: analysis.id, rootCauseAnalysisId: rca.id, planId: plan.id, executionId: row.id,
    }],
    skipDuplicates: true,
  });
  if (count === 0) return;
  await tx.incidentMemoryEmbedding.create({
    data: { memoryId, version: embeddingVersion, inputHash: contentHash },
  });
}
