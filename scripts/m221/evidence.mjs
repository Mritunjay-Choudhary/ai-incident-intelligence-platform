import assert from "node:assert/strict";
import { createEvidenceResolver } from "../src/analysis/identity.js";
import { prisma } from "../src/config/database.js";
import { validateStoredResult } from "../src/rca/prompt.js";

if (process.env.DATABASE_URL !== "postgresql://postgres:m221-disposable@postgres:5432/m221_pipeline") {
  throw new Error("Expected the disposable Milestone 22.1.1 database");
}

try {
  const incident = await prisma.incident.findFirstOrThrow({
    where: { title: "High Payment Service error rate", pipelineEligible: true },
    include: { pipelineStages: true, contexts: true, outbox: true },
  });
  const [snapshot] = incident.contexts;
  const [outbox] = incident.outbox;
  const stages = Object.fromEntries(incident.pipelineStages.map((row) => [row.kind, row]));
  assert.equal(outbox.collectionId, snapshot.collectionId);
  assert.ok(snapshot.windowStart < snapshot.windowEnd);
  assert.ok(snapshot.finalizedAt >= snapshot.capturedAt);
  assert.deepEqual(outbox.collectionFinalizedAt, snapshot.finalizedAt);
  assert.equal(snapshot.status, "COMPLETE");
  assert.equal(stages.ANALYSIS.inputId, snapshot.id);
  const analysis = await prisma.incidentEvidenceAnalysis.findUniqueOrThrow({ where: { id: stages.ANALYSIS.resultId } });
  assert.equal(analysis.collectionId, snapshot.collectionId);
  assert.equal(analysis.inputHash, analysis.result.inputHash);
  assert.equal(analysis.inputHash, analysis.aiContext.inputHash);
  const resolver = createEvidenceResolver(snapshot, analysis.result);
  for (const source of ["metrics", "logs", "traces"]) {
    assert.equal(snapshot[source + "Status"], "SUCCESS");
    assert.ok(resolver.matchesSource(source));
  }

  assert.equal(stages.RCA.inputId, analysis.id);
  const rca = await prisma.incidentRootCauseAnalysis.findUniqueOrThrow({ where: { id: stages.RCA.resultId } });
  assert.equal(rca.provider, "mock");
  assert.equal(rca.evidenceAnalysisId, analysis.id);
  assert.equal(rca.state, "COMPLETED");
  validateStoredResult(rca.result, rca.evidenceMap, analysis.aiContext, rca.budget.omittedObservations);
  const pointers = new Set(Object.values(rca.evidenceMap).flatMap(({ refs }) => refs));
  assert.ok(pointers.size > 0);
  for (const pointer of pointers) resolver.resolve(pointer);
  assert.equal(stages.RECOMMENDATION.inputId, rca.id);
  const plan = await prisma.incidentRemediationPlan.findUniqueOrThrow({ where: { id: stages.RECOMMENDATION.resultId } });
  assert.equal(plan.rootCauseAnalysisId, rca.id);
  assert.equal(await prisma.incidentRemediationExecution.count(), 0);

  const queries = snapshot.metricsData.queries;
  const errors = queries.find((query) => query.name === "http_5xx_error_rate_by_route");
  const positiveSamples = errors.series.flatMap((series) => series.samples).filter(({ value }) => value > 0).length;
  const errorLogs = snapshot.logsData.entries.filter((entry) => entry.route === "/api/payments" && entry.statusCode === 500).length;
  const errorSpans = snapshot.tracesData.traces.flatMap(({ spans }) => spans).filter((span) => span.error).length;
  assert.ok(positiveSamples > 0 && errorLogs > 0 && errorSpans > 0);
  console.log(JSON.stringify({
    incidentId: incident.id, outboxId: outbox.id, collectionId: snapshot.collectionId,
    snapshotId: snapshot.id, analysisId: analysis.id, rcaId: rca.id, recommendationId: plan.id,
    windowStart: snapshot.windowStart, windowEnd: snapshot.windowEnd, finalizedAt: snapshot.finalizedAt,
    positive5xxSamples: positiveSamples, paymentErrorLogs: errorLogs, errorSpans,
    metricQueries: queries.length, traces: snapshot.tracesData.traces.length, evidencePointers: pointers.size,
    analysisLimitations: analysis.aiContext.limitations,
  }));
} finally {
  await prisma.$disconnect();
}
