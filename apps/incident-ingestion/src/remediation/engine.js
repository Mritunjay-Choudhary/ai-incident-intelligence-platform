import { digest } from "../analysis/identity.js";
import { PROCESSOR_VERSION, CONTEXT_VERSION } from "../analysis/contracts.js";
import { INPUT_VERSION, SCHEMA_VERSION } from "../rca/contracts.js";
import { validateStoredResult } from "../rca/prompt.js";
import {
  ACTION_CATALOG, CATALOG_VERSION, ENGINE_VERSION, POLICY_VERSION, SUPPORTED_SERVICE, remediationConfiguration,
} from "./catalog.js";
import { conflictingSignals, readSignals, SOURCES } from "./signals.js";

const severityBoost = { LOW: 0, MEDIUM: 3, HIGH: 6, CRITICAL: 10 };
const correctionTypes = {
  errors: "PROPOSE_DISABLE_SIMULATED_ERROR",
  latency: "PROPOSE_DISABLE_SIMULATED_LATENCY",
};
const maxReferences = 4;

function iso(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value) return value;
  return null;
}

function validateInputs(rca, analysis, context) {
  const { result, aiContext } = analysis;
  if (rca.state !== "COMPLETED") throw new TypeError("A completed RCA is required");
  if (rca.inputVersion !== INPUT_VERSION || rca.schemaVersion !== SCHEMA_VERSION ||
      analysis.processorVersion !== PROCESSOR_VERSION || result?.processorVersion !== PROCESSOR_VERSION ||
      aiContext?.processorVersion !== PROCESSOR_VERSION || aiContext.contextVersion !== CONTEXT_VERSION ||
      rca.evidenceAnalysisId !== analysis.id || result.incident?.id !== context.incident?.id ||
      context.incidentId !== context.incident?.id ||
      ![result, aiContext].every((item) => item.inputHash === analysis.inputHash &&
        item.collection?.collectionId === analysis.collectionId && analysis.collectionId === context.collectionId) ||
      digest(aiContext.incident) !== digest(result.incident) || digest(aiContext.coverage) !== digest(result.coverage) ||
      digest(aiContext.collection) !== digest(result.collection)) {
    throw new TypeError("Incompatible linked evidence analysis");
  }
  validateStoredResult(rca.result, rca.evidenceMap, aiContext, rca.budget?.omittedObservations);
}

export function completeCoverage(coverage) {
  return ["SUCCESS", "EMPTY"].includes(coverage?.status) &&
    !["excluded", "pending", "partial", "incomplete", "truncated", "malformed", "failedQueries",
      "incompleteTraces", "undefinedSamples"].some((field) => coverage[field]);
}

// A single supported claim must cite the exact verified pair through distinct
// direct sources. Model statements and hypothesis confidence have no role.
function corroboratedPair(signals, rca, window, configuration) {
  const eligible = (signal) => signal.correctable && signal.route === "/api/payments" &&
    signal.time >= window.start && signal.time <= window.end;
  let best = null;
  for (const { evidenceIds } of rca.result.supportedConclusions) {
    const cited = new Set(evidenceIds.flatMap((id) => {
      const entry = rca.evidenceMap[id];
      return entry.source === "correlation" ? [] : entry.refs;
    }));
    const matching = signals.filter((signal) => eligible(signal) && signal.refs.some((ref) => cited.has(ref)));
    const metrics = matching.filter((signal) => signal.source === "metrics" &&
      signal.latestAt >= signal.time && signal.latestAt <= window.end);
    const events = matching.filter((signal) => signal.source !== "metrics");
    for (const metric of metrics) {
      for (const event of events) {
        if (Math.abs(metric.time - event.time) > configuration.corroborationWindowMs) continue;
        const expiresAt = Math.min(metric.time, event.time) + configuration.maxEvidenceAgeMs;
        if (!best || expiresAt > best.expiresAt) best = { signals: [metric, event], expiresAt };
      }
    }
  }
  return best;
}

function observationRefs(signals, analysis, citations) {
  const refs = new Map();
  // Give each source one slot before adding its remaining references.
  const ordered = [...SOURCES.map((source) => signals.find((item) => item.source === source)).filter(Boolean), ...signals];
  for (const signal of ordered) {
    for (const pointer of signal.refs) {
      refs.set(pointer, {
        kind: "OBSERVATION", source: signal.source, evidenceAnalysisId: analysis.id,
        collectionId: analysis.collectionId, pointer, sourceHash: analysis.result.sourceHashes[signal.source],
        rcaEvidenceId: citations.get(pointer) ?? null,
      });
      if (refs.size === maxReferences) return [...refs.values()];
    }
  }
  return [...refs.values()];
}

/** @param {import("./catalog.js").ActionType} actionType */
function recommendation(actionType, evidenceReferences, severity, limited, expiresAt = null) {
  const { basePriority, ...template } = ACTION_CATALOG[actionType];
  const correction = template.kind === "CONDITIONAL_CORRECTION";
  const evidenceSourceCount = new Set(
    evidenceReferences.filter(({ kind }) => kind === "OBSERVATION").map(({ source }) => source),
  ).size;
  const ranking = {
    basePriority, incidentSeverity: severityBoost[severity] ?? 0,
    evidenceSourceCount, evidenceSourceBonus: Math.max(0, evidenceSourceCount - 1) * 5,
    limitedEvidencePenalty: limited ? 10 : 0,
    riskPenalty: correction ? 20 : 0,
  };
  const priority = basePriority + ranking.incidentSeverity + ranking.evidenceSourceBonus -
    ranking.limitedEvidencePenalty - ranking.riskPenalty;
  return {
    actionType, affectedService: SUPPORTED_SERVICE, ...template, evidenceReferences, priority, ranking,
    support: correction ? "CORROBORATED_OBSERVATIONS" : evidenceSourceCount ? "OBSERVATIONS" : "COVERAGE_ONLY",
    approvalRequirements: correction
      ? { required: true, reviewer: "SIMULATOR_OWNER", status: "MANUAL_REVIEW_REQUIRED" }
      : { required: false, reviewer: null, status: "READ_ONLY" },
    expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    executionAllowed: false,
  };
}

export function buildRemediationPlan(rca, latestFiringAlertAt, now, overrides) {
  const configuration = remediationConfiguration(overrides);
  if (!Number.isSafeInteger(now)) throw new TypeError("Invalid evaluation time");
  const analysis = rca.evidenceAnalysis;
  const context = analysis.context;
  validateInputs(rca, analysis, context);
  const { result, aiContext } = analysis;
  const current = context.incident;
  const incident = {
    id: current.id, service: current.service === SUPPORTED_SERVICE ? current.service : null,
    status: current.status, severity: Object.hasOwn(severityBoost, current.severity) ? current.severity : null,
    startedAt: iso(current.startedAt), resolvedAt: iso(current.resolvedAt),
    latestFiringAlertAt: iso(latestFiringAlertAt),
  };
  const windowEnd = Date.parse(result.collection.windowEnd);
  const future = windowEnd > now;
  const stale = now - windowEnd >= configuration.maxEvidenceAgeMs;
  const active = incident.status === "FIRING" && current.resolvedAt === null;
  const lifecycleMatches = result.incident.status === "FIRING" && result.incident.resolvedAt === null &&
    incident.startedAt && result.incident.startedAt === incident.startedAt &&
    incident.latestFiringAlertAt && Date.parse(incident.latestFiringAlertAt) <= windowEnd;
  const supported = incident.service === SUPPORTED_SERVICE && result.incident.service === incident.service;
  const currentCollection = {
    windowStart: iso(context.windowStart), windowEnd: iso(context.windowEnd),
    capturedAt: iso(context.capturedAt), status: context.status,
  };
  const limitations = [];
  const recommendations = [];
  if (!supported) limitations.push("UNSUPPORTED_SERVICE");
  if (!active) limitations.push("INCIDENT_NOT_FIRING");
  else if (!lifecycleMatches) limitations.push("INCIDENT_LIFECYCLE_UNVERIFIED");
  if (future) limitations.push("EVIDENCE_WINDOW_IN_FUTURE");
  if (stale) limitations.push("STALE_EVIDENCE");

  let matchingSources = null;
  if (supported) {
    const signals = readSignals(context, result, analysis.configuration.slowTraceMs);
    matchingSources = signals.matching;
    const revisionChanged = SOURCES.some((source) => !signals.matching[source]) ||
      Object.keys(currentCollection).some((key) => currentCollection[key] !== result.collection[key]);
    const truncated = SOURCES.some((source) => result.coverage[source]?.truncated) ||
      ["omittedMetricSeries", "omittedFindings", "omittedCorrelations"].some((key) => aiContext.truncation[key] !== 0) ||
      rca.budget.omittedObservations > 0;
    const incomplete = result.collection.status !== "COMPLETE" || signals.missingPointer ||
      SOURCES.some((source) => !completeCoverage(result.coverage[source])) ||
      result.limitations.some((code) => /\.(unverified_source_window|legacy_evidence_excluded)$/.test(code));
    const insufficient = rca.result.assessment === "INSUFFICIENT";
    const conflict = conflictingSignals(signals);
    if (revisionChanged) limitations.push("EVIDENCE_REVISION_CHANGED");
    if (incomplete) limitations.push("EVIDENCE_COVERAGE_LIMITED");
    if (truncated) limitations.push("EVIDENCE_TRUNCATED");
    if (insufficient) limitations.push("INSUFFICIENT_RCA_EVIDENCE");
    if (rca.result.missingEvidence.length) limitations.push("RCA_REPORTS_EVIDENCE_GAPS");
    if (conflict.length) limitations.push("CONFLICTING_SIGNALS");
    const coverageLimited = revisionChanged || incomplete || truncated || future || stale || insufficient ||
      Boolean(rca.result.missingEvidence.length);
    const limited = coverageLimited || Boolean(conflict.length);
    const citations = new Map();
    for (const id of Object.keys(rca.evidenceMap).sort()) {
      const entry = rca.evidenceMap[id];
      if (entry.source === "correlation") continue;
      for (const ref of entry.refs) if (!citations.has(ref)) citations.set(ref, id);
    }
    function add(type, observations, expiresAt) {
      if (!observations.length) return;
      const refs = observationRefs(observations, analysis, citations);
      recommendations.push(recommendation(type, refs, incident.severity, limited, expiresAt));
    }
    add("RECONCILE_TELEMETRY", conflict);
    add("CHECK_TARGET_REACHABILITY", signals.scrapesDown);
    add("INVESTIGATE_HTTP_ERRORS", signals.errors);
    add("INVESTIGATE_LATENCY", signals.latency);
    if (!recommendations.length && !limited) {
      add("REVIEW_NORMAL_READINGS", [...signals.scrapesUp, ...signals.zeroErrors]);
    }
    if (coverageLimited || !recommendations.length) {
      const refs = [{
        kind: "COVERAGE", pointer: "/coverage", evidenceAnalysisId: analysis.id, collectionId: analysis.collectionId,
      }];
      recommendations.push(recommendation("VERIFY_EVIDENCE_COVERAGE", refs, incident.severity, limited));
    }
    if (!limited && active && lifecycleMatches && !signals.scrapesDown.length &&
        rca.result.assessment === "SUPPORTED" && rca.result.affectedServices.includes(SUPPORTED_SERVICE)) {
      const window = {
        start: Math.max(Date.parse(result.collection.windowStart), Date.parse(incident.startedAt),
          Date.parse(incident.latestFiringAlertAt)),
        end: windowEnd,
      };
      for (const [key, type] of Object.entries(correctionTypes)) {
        const pair = corroboratedPair(signals[key], rca, window, configuration);
        if (pair && pair.expiresAt > now) add(type, pair.signals, pair.expiresAt);
        else if (pair && !limitations.includes("STALE_CORROBORATION")) limitations.push("STALE_CORROBORATION");
      }
    }
  }

  recommendations.sort((a, b) => b.priority - a.priority ||
    a.ranking.riskPenalty - b.ranking.riskPenalty ||
    (a.actionType < b.actionType ? -1 : 1));
  const selected = recommendations.slice(0, configuration.maxRecommendations);
  const inputState = {
    incident, currentCollection, matchingSources, limitations,
    rca: { id: rca.id, requestHash: rca.requestHash, promptVersion: rca.promptVersion ?? null,
      ...(rca.memoryId && { assessmentMode: rca.assessmentMode, memorySearchId: rca.memorySearchId,
        memoryId: rca.memoryId, memoryHash: rca.memoryHash }),
      assessment: rca.result.assessment,
      revision: digest({ result: rca.result, evidenceMap: rca.evidenceMap, budget: rca.budget }) },
    evidence: { id: analysis.id, processorVersion: analysis.processorVersion, inputHash: analysis.inputHash,
      revision: digest({ result, aiContext, configuration: analysis.configuration }) },
    eligibleCorrections: recommendations.filter(({ kind }) => kind === "CONDITIONAL_CORRECTION")
      .map(({ actionType, expiresAt }) => ({ actionType, expiresAt })),
  };
  const identity = {
    rootCauseAnalysisId: rca.id, engineVersion: ENGINE_VERSION, policyVersion: POLICY_VERSION,
    catalogVersion: CATALOG_VERSION, configuration, inputState,
  };
  return {
    ...identity, inputHash: digest(identity), executionAllowed: false,
    result: { executionAllowed: false, causalStatus: "UNCONFIRMED", limitations, recommendations: selected },
  };
}
