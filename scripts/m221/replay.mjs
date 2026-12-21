import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { prisma } from "../src/config/database.js";
import { contextCollectionJobId, createContextQueue, enqueueContextCollection } from "../src/queue/contextQueue.js";

const target = "postgresql://postgres:m221-disposable@postgres:5432/m221_pipeline";
if (process.env.DATABASE_URL !== target || process.env.REDIS_URL !== "redis://redis:6379") {
  throw new Error("Expected the disposable Milestone 22.1.1 database and Redis");
}

async function artifacts(incidentId) {
  const outbox = await prisma.outbox.findMany({ where: { incidentId } });
  const context = await prisma.incidentContext.findMany({ where: { incidentId } });
  const stages = await prisma.incidentPipelineStage.findMany({ where: { incidentId }, orderBy: { id: "asc" } });
  const collectionId = context[0]?.collectionId;
  const analyses = await prisma.incidentEvidenceAnalysis.findMany({ where: { collectionId } });
  const reports = await prisma.incidentRootCauseAnalysis.findMany({
    where: { evidenceAnalysis: { collectionId } },
  });
  const plans = await prisma.incidentRemediationPlan.findMany({
    where: { rootCauseAnalysis: { evidenceAnalysis: { collectionId } } },
  });
  return { outbox, context, stages, analyses, reports, plans };
}

const { queue, connection } = createContextQueue();
try {
  const incident = await prisma.incident.findFirstOrThrow({
    where: { title: "High Payment Service error rate", status: "RESOLVED", pipelineEligible: true },
    include: { alerts: { include: { alert: { include: {
      events: { where: { status: "RESOLVED" }, take: 1, orderBy: { receivedAt: "asc" } },
    } } } } },
  });
  const before = await artifacts(incident.id);
  assert.deepEqual(Object.values(before).map((rows) => rows.length), [1, 1, 3, 1, 1, 1]);
  const alerts = incident.alerts.map(({ alert }) => alert.events[0].payload);
  const [{ labels, annotations }] = alerts;
  const message = {
    receiver: "incident-ingestion", status: "resolved", version: "4", groupKey: incident.groupKey,
    groupLabels: { alertname: labels.alertname, service: labels.service },
    commonLabels: labels, commonAnnotations: annotations, truncatedAlerts: 0,
    externalURL: "http://alertmanager:9093", alerts,
  };
  const notifyCount = () => prisma.alertEvent.count({
    where: { alert: { incidents: { some: { incidentId: incident.id } } }, status: "RESOLVED" },
  });
  const initialEvents = await notifyCount();
  const deliver = (authorization = {}) => fetch("http://incident-ingestion:3002/api/v1/alerts/webhook", {
    method: "POST", headers: { "Content-Type": "application/json", ...authorization }, body: JSON.stringify(message),
    signal: AbortSignal.timeout(5_000),
  });
  let authorization;
  if (process.env.ALERTMANAGER_WEBHOOK_TOKEN) {
    const denied = await deliver();
    assert.equal(denied.status, 401);
    await denied.arrayBuffer();
    assert.equal(await notifyCount(), initialEvents);
    authorization = { authorization: `Bearer ${process.env.ALERTMANAGER_WEBHOOK_TOKEN}` };
  }
  for (let n = 0; n < 2; n++) {
    const response = await deliver(authorization);
    assert.ok(response.ok);
    await response.arrayBuffer();
  }
  assert.equal(await notifyCount(), initialEvents + 2 * alerts.length);
  const { incidentId, collectionId } = before.outbox[0];
  const jobId = contextCollectionJobId(collectionId);
  const existing = await queue.getJob(jobId);
  assert.equal(await existing.getState(), "completed");
  const finishedBefore = existing.finishedOn;
  assert.ok(Number.isSafeInteger(finishedBefore) && finishedBefore > 0);
  assert.equal((await enqueueContextCollection(queue, { incidentId, collectionId })).id, existing.id);
  assert.equal((await queue.getJob(jobId)).finishedOn, finishedBefore);

  await existing.retry("completed");
  for (let n = 0; n < 40; n++) {
    const current = await queue.getJob(jobId);
    if (await current.getState() === "completed" && current.finishedOn > finishedBefore) break;
    await wait(500);
  }
  const replayed = await queue.getJob(jobId);
  assert.equal(await replayed.getState(), "completed");
  assert.ok(replayed.finishedOn > finishedBefore);
  assert.deepEqual(await artifacts(incident.id), before);
  console.log(JSON.stringify({
    incidentId, collectionId, jobId, bullmqFinishedBefore: new Date(finishedBefore),
    bullmqFinishedAfter: new Date(replayed.finishedOn), resolvedEventsBefore: initialEvents,
    resolvedEventsAfter: await notifyCount(), duplicatePipelineArtifacts: 0,
  }));
} finally {
  await queue.close();
  await connection.quit();
  await prisma.$disconnect();
}
