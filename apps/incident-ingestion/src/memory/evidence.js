import { digest } from "../analysis/identity.js";
import { processEvidence } from "../analysis/process.js";
import { completeCoverage } from "../remediation/engine.js";
import { EXECUTION_POLICY as policy, TARGET } from "../remediation/executionPolicy.js";
import { conflictingSignals, readSignals, SOURCES } from "../remediation/signals.js";
import { symptomIdentity } from "./verified.js";

// Query evidence comes from the stored analysis, never from search terms or a caller-supplied fingerprint.
export async function queryEvidence(tx, id, now, includePair = false) {
  const row = await tx.incidentEvidenceAnalysis.findUniqueOrThrow({
    where: { id },
    include: { context: { include: { incident: { select: {
      id: true, title: true, service: true, severity: true, status: true, startedAt: true, resolvedAt: true,
    } } } } },
  });
  const { context, result } = row;
  const { incident, incidentId, collectionId, windowEnd, capturedAt } = context;
  if (incident.service !== TARGET || incident.status !== "FIRING" || incident.resolvedAt ||
      capturedAt < windowEnd || capturedAt.getTime() > now || now - windowEnd >= policy.maximumEvidenceAgeMs) {
    return { reason: "INELIGIBLE_INCIDENT" };
  }
  const latest = await tx.alert.findFirst({
    where: { currentStatus: "FIRING", incidents: { some: { incidentId } } },
    orderBy: { startsAt: "desc" }, select: { startsAt: true },
  });
  if (!latest || latest.startsAt > windowEnd ||
      await tx.incidentContext.findFirst({ where: { incidentId, id: { not: context.id }, capturedAt: { gte: capturedAt } }, select: { id: true } }) ||
      await tx.incidentEvidenceAnalysis.findFirst({ where: { collectionId, id: { not: id }, createdAt: { gte: row.createdAt } }, select: { id: true } })) {
    return { reason: "SUPERSEDED" };
  }

  try {
    const rebuilt = processEvidence(context, row.configuration);
    if (row.processorVersion !== rebuilt.processorVersion || row.inputHash !== rebuilt.inputHash ||
        digest(result) !== digest(rebuilt.result) || digest(row.aiContext) !== digest(rebuilt.aiContext)) {
      return { reason: "EVIDENCE_CHANGED" };
    }
    const signals = readSignals(context, result, row.configuration.slowTraceMs);
    if (signals.missingPointer || signals.scrapesDown.length || conflictingSignals(signals).length ||
        (signals.errors.length && signals.latency.length)) return { reason: "CONFLICTING_EVIDENCE" };
    const kind = signals.errors.length ? "error" : "latency";
    const start = Math.max(incident.startedAt.getTime(), latest.startsAt.getTime(), context.windowStart.getTime());
    const observations = (kind === "error" ? signals.errors : signals.latency).filter(item =>
      item.correctable && item.route === "/api/payments" && item.time >= start && item.time <= windowEnd &&
      now - item.time < policy.maximumEvidenceAgeMs);
    if (!observations.length) return { reason: "NO_SUPPORTED_SYMPTOM" };
    const { symptoms, fingerprint } = symptomIdentity(kind);
    const series = new Map(result.summaries.metrics.series.map(row => [row.ref, row]));
    const metrics = observations.filter(item => item.source === "metrics" &&
      item.latestAt >= item.time && item.latestAt <= windowEnd &&
      series.get(item.refs[1])?.overall.latest > symptoms.threshold);
    let pair;
    for (const event of observations) {
      if (event.source === "metrics") continue;
      const metric = metrics.find(item => Math.abs(item.time - event.time) <= policy.maximumCorroborationMs);
      if (metric) {
        pair = [metric, event];
        break;
      }
    }
    const complete = context.status === "COMPLETE" && !result.omittedFindings &&
      SOURCES.every(source => completeCoverage(result.coverage[source])) &&
      !result.limitations.some(code => /unverified_source_window|legacy_evidence_excluded/.test(code));
    return {
      incidentId, kind, inputHash: row.inputHash, corroborated: Boolean(pair && complete),
      ...(includePair && { pair, aiContext: rebuilt.aiContext }),
      fingerprint: metrics.length ? fingerprint : null,
    };
  } catch {
    return { reason: "INVALID_EVIDENCE" };
  }
}
