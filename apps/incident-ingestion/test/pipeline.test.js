import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import test, { after, before } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "../dist/generated/prisma/client.js";
import { rcaSnapshot } from "../fixtures/rca.js";
import { processCollection } from "../src/analysis/persistence.js";
import { databaseNow } from "../src/rca/automaticBudget.js";
import { mockProvider, ProviderError } from "../src/rca/contracts.js";
import { contextCollectionJobId } from "../src/queue/contextQueue.js";
import { persistAlertmanagerPayload } from "../src/services/alertPersistence.js";
import { collectionError } from "../src/workers/contextCollector.js";
import { finalizeCollection, reconcileContextDelivery } from "../src/workers/contextFinalization.js";
import { processContextCollectionJob } from "../src/workers/contextJobProcessor.js";
import { claimPipelineStage, pipelineConfiguration, processPipelineStage, recoverPipelineStage } from "../src/workers/pipelineStages.js";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const disabled = pipelineConfiguration({});
const enabled = {
  enabled: true, provider: "mock", settings: { model: "fixture", maxAttempts: 1 },
  dailyRequestLimit: 100, concurrency: 1,
};
const validResponse = {
  attempts: 1,
  value: {
    assessment: "OBSERVATIONS", summary: "Sampled errors increased.",
    symptoms: [{ statement: "Payment errors increased.", evidenceIds: ["E1"] }],
    hypotheses: [], affectedServices: ["payment-service"], supportedConclusions: [],
    missingEvidence: [], recommendedInvestigations: ["Check requests around onset."],
  },
};
let db;
let server;
let pool;
let prisma;

before(async () => {
  db = await PGlite.create({ extensions: { vector } });
  const directories = await readdir(migrations, { withFileTypes: true });
  for (const entry of directories.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    await db.exec(await readFile(new URL(entry.name + "/migration.sql", migrations), "utf8"));
  }
  server = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 1 });
  await server.start();
  pool = new pg.Pool({ connectionString: "postgresql://postgres@" + server.getServerConn() + "/postgres", max: 1 });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
});

after(async () => {
  await prisma?.$disconnect();
  await pool?.end();
  await server?.stop();
  await db?.close();
});

async function seed({ historical = false } = {}) {
  const { incident, ...snapshot } = rcaSnapshot("http-errors");
  const groupKey = randomUUID();
  if (historical) {
    await prisma.incident.create({ data: { ...incident, id: randomUUID(), groupKey, title: "Historical" } });
  }
  const labels = { alertname: "HighPaymentServiceErrorRate", service: "payment-service", severity: "warning" };
  const payload = {
    groupKey, truncatedAlerts: 0, groupLabels: labels, commonLabels: labels, commonAnnotations: {},
    alerts: [{
      fingerprint: randomUUID(), status: "firing", startsAt: incident.startedAt,
      endsAt: "0001-01-01T00:00:00Z", labels, annotations: {},
    }],
  };
  await persistAlertmanagerPayload(payload, prisma);
  await persistAlertmanagerPayload(payload, prisma);
  const saved = await prisma.incident.findUniqueOrThrow({ where: { groupKey } });
  const incidentId = saved.id;
  const collectionId = saved.initialContextCollectionId;
  assert.equal(await prisma.outbox.count({ where: { incidentId } }), 1);
  return {
    snapshot, saved, incidentId, collectionId,
    job: { id: contextCollectionJobId(collectionId), data: { incidentId, collectionId }, opts: { attempts: 5 } },
  };
}

function collect(fixture, overrides = {}) {
  const { snapshot, job } = fixture;
  return processContextCollectionJob(job, {
    prismaClient: prisma, logger: { info() {} }, finalize: finalizeCollection,
    capturedAt: new Date(snapshot.capturedAt),
    collectMetrics: () => ({ status: snapshot.metricsStatus, data: { ...snapshot.metricsData, window: undefined } }),
    collectLogs: () => ({ status: snapshot.logsStatus, data: { ...snapshot.logsData, window: undefined } }),
    collectTraces: () => ({ status: "EMPTY", data: null }),
    ...overrides,
  });
}

const stages = (incidentId) => prisma.incidentPipelineStage.findMany({ where: { incidentId } });
const stageByKind = async (incidentId, kind) => (await stages(incidentId)).find((stage) => stage.kind === kind);

async function advance(fixture, kind, options = {}) {
  const stage = await claimPipelineStage(prisma);
  assert.equal(stage?.collectionId, fixture.collectionId);
  assert.equal(stage.kind, kind);
  await processPipelineStage(prisma, stage, { policy: enabled, ...options });
  return stage;
}

test("duplicate deliveries progress once through validated RCA and recommendation without creating corrective actions", async () => {
  const fixture = await seed();
  assert.equal(fixture.saved.pipelineEligible, true);
  await Promise.all([collect(fixture), collect(fixture)]);
  assert.equal((await stages(fixture.incidentId)).length, 1);
  const claims = await Promise.all([claimPipelineStage(prisma), claimPipelineStage(prisma)]);
  assert.equal(claims.filter(Boolean).length, 1);
  const analysis = claims.find(Boolean);
  await Promise.all([processPipelineStage(prisma, analysis, { policy: enabled }),
    processPipelineStage(prisma, analysis, { policy: enabled })]);
  assert.equal(await prisma.incidentEvidenceAnalysis.count({ where: { collectionId: fixture.collectionId } }), 1);
  let calls = 0;
  const providerFactory = () => mockProvider(() => { calls++; return validResponse; });
  const rca = await advance(fixture, "RCA", { providerFactory });
  await processPipelineStage(prisma, rca, { policy: enabled, providerFactory });
  assert.equal(calls, 1);
  await advance(fixture, "RECOMMENDATION");
  const result = await stageByKind(fixture.incidentId, "RECOMMENDATION");
  assert.equal(result.state, "COMPLETED");
  assert.equal(await prisma.incidentRemediationPlan.count({ where: { id: result.resultId } }), 1);
  assert.equal(await prisma.incidentRemediationExecution.count({ where: { planId: result.resultId } }), 0);
});

test("finalization and its successor roll back together and can recover after process or database failure", async () => {
  const fixture = await seed();
  await assert.rejects(collect(fixture, { async finalize(tx, snapshot) {
    await finalizeCollection(tx, snapshot);
    throw new Error("database connection lost before commit");
  } }), /connection lost/);
  const where = { collectionId: fixture.collectionId };
  assert.equal((await prisma.incidentContext.findUniqueOrThrow({ where })).finalizedAt, null);
  assert.equal((await prisma.outbox.findUniqueOrThrow({ where })).collectionFinalizedAt, null);
  assert.deepEqual(await stages(fixture.incidentId), []);
  await collect(fixture);
  const interrupted = await claimPipelineStage(prisma);
  await prisma.incidentPipelineStage.update({
    where: { id: interrupted.id }, data: { availableAt: new Date(0) },
  });
  await advance(fixture, "ANALYSIS", { policy: disabled });
  assert.equal((await stageByKind(fixture.incidentId, "RCA")).state, "SKIPPED");
  assert.equal(await prisma.incidentRootCauseAnalysis.count({
    where: { evidenceAnalysis: { collectionId: fixture.collectionId } },
  }), 0);
});

test("retry exhaustion finalizes partial and wholly failed snapshots and retains evidence limitations", async () => {
  const failing = () => ({ status: "FAILED", data: null, error: collectionError("http_503", "Unavailable", true) });
  for (const totalFailure of [false, true]) {
    const fixture = await seed();
    const options = { collectLogs: failing, collectTraces: failing, ...(totalFailure && { collectMetrics: failing }) };
    await assert.rejects(collect(fixture, options), /Retryable context collection failures/);
    assert.deepEqual(await stages(fixture.incidentId), []);
    fixture.job.attemptsMade = 4;
    await assert.rejects(collect(fixture, options), /Retryable context collection failures/);
    const snapshot = await prisma.incidentContext.findUniqueOrThrow({ where: { collectionId: fixture.collectionId } });
    assert.equal(snapshot.status, totalFailure ? "FAILED" : "PARTIAL");
    assert.equal(Boolean(snapshot.metricsData), !totalFailure);
    assert.equal(snapshot.logsError.code, "http_503");
    await advance(fixture, "ANALYSIS", { policy: disabled });
    const analysis = await prisma.incidentEvidenceAnalysis.findUniqueOrThrow({
      where: { id: (await stageByKind(fixture.incidentId, "ANALYSIS")).resultId },
    });
    assert.ok(analysis.aiContext.limitations.length);
  }
});

test("Redis delivery loss reuses the job ID, and terminal collection after a DB outage is recovered", async () => {
  const fixture = await seed();
  await assert.rejects(collect(fixture, { finalize: () => { throw new Error("write unavailable"); } }), /write unavailable/);
  const where = { collectionId: fixture.collectionId };
  await prisma.outbox.update({ where, data: { status: "DISPATCHED" } });
  const added = [];
  const queue = {
    getJob: async () => undefined,
    add: async (_name, data, options) => { added.push([data, options.jobId]); },
  };
  await reconcileContextDelivery(prisma, queue, fixture);
  assert.deepEqual(added, [[fixture.job.data, fixture.job.id]]);
  queue.getJob = async () => ({ getState: async () => "failed" });
  await prisma.outbox.update({ where, data: { leaseExpiresAt: null } });
  await reconcileContextDelivery(prisma, queue, fixture);
  const snapshot = await prisma.incidentContext.findUniqueOrThrow({ where: { collectionId: fixture.collectionId } });
  assert.equal(snapshot.metricsError?.code, "collection_exhausted");
  assert.ok(snapshot.finalizedAt);
  await advance(fixture, "ANALYSIS", { policy: disabled });
});

test("terminal collection without a usable snapshot records the failure without inventing analysis input", async () => {
  const fixture = await seed();
  await assert.rejects(collect(fixture, { capturedAt: new Date(NaN) }), /Capture timestamp is invalid/);
  await prisma.outbox.update({ where: { collectionId: fixture.collectionId }, data: { status: "DISPATCHED" } });
  await reconcileContextDelivery(prisma, {
    getJob: async () => ({ getState: async () => "failed" }),
  }, fixture);
  const dispatch = await prisma.outbox.findUniqueOrThrow({ where: { collectionId: fixture.collectionId } });
  assert.equal(dispatch.collectionFailureCode, "context_unavailable");
  assert.ok(dispatch.collectionFinalizedAt);
  assert.deepEqual(await stages(fixture.incidentId), []);
});

test("local quota defers, then a provider ambiguity remains uncertain without a recommendation or replay", async () => {
  const fixture = await seed();
  await collect(fixture);
  await advance(fixture, "ANALYSIS");
  let calls = 0;
  const providerFactory = () => mockProvider(() => {
    calls++;
    throw new ProviderError("timeout", { uncertain: true, attempts: 1 });
  });
  const day = new Date(await databaseNow(prisma));
  day.setUTCHours(0, 0, 0, 0);
  await prisma.rcaRequestBudget.upsert({ where: { day }, create: { day, used: 100 }, update: { used: 100 } });
  await advance(fixture, "RCA", { providerFactory });
  const deferred = await stageByKind(fixture.incidentId, "RCA");
  assert.equal(deferred.state, "QUOTA_DEFERRED");
  assert.equal(deferred.failureCount, 0);
  assert.equal(calls, 0);
  await prisma.rcaRequestBudget.update({ where: { day }, data: { used: 0 } });
  await prisma.incidentPipelineStage.update({ where: { id: deferred.id }, data: { availableAt: new Date(0) } });
  const uncertain = await advance(fixture, "RCA", { providerFactory });
  await processPipelineStage(prisma, uncertain, { policy: enabled, providerFactory });
  assert.equal(calls, 1);
  assert.equal((await stageByKind(fixture.incidentId, "RCA")).state, "UNCERTAIN");
  assert.equal(await stageByKind(fixture.incidentId, "RECOMMENDATION"), undefined);
});

test("provider quota and invalid RCA results never create recommendations", async () => {
  for (const failure of ["quota", "invalid_output"]) {
    const fixture = await seed();
    await collect(fixture);
    await advance(fixture, "ANALYSIS");
    await advance(fixture, "RCA", { providerFactory: () => mockProvider(() => {
      if (failure === "quota") throw new ProviderError("quota", { attempts: 1 });
      return { attempts: 1, value: {} };
    }) });
    const rca = await stageByKind(fixture.incidentId, "RCA");
    assert.equal(rca.state, failure === "quota" ? "QUOTA_DEFERRED" : "FAILED");
    assert.equal(rca.failureCode, failure);
    assert.equal(rca.availableAt, null);
    assert.equal(await stageByKind(fixture.incidentId, "RECOMMENDATION"), undefined);
  }
});

test("an expired RCA stage owner cannot admit a request and an opted-out worker can settle its successor claim", async () => {
  const fixture = await seed();
  await collect(fixture);
  await advance(fixture, "ANALYSIS");
  const expired = await claimPipelineStage(prisma);
  await prisma.incidentPipelineStage.update({ where: { id: expired.id }, data: { availableAt: new Date(0) } });
  let calls = 0;
  const providerFactory = () => mockProvider(() => { calls++; return validResponse; });
  await processPipelineStage(prisma, expired, { policy: enabled, providerFactory });
  assert.equal(calls, 0);
  await advance(fixture, "RCA", { policy: disabled, providerFactory });
  await processPipelineStage(prisma, expired, { policy: enabled, providerFactory });
  assert.equal(calls, 0);
  assert.equal((await stageByKind(fixture.incidentId, "RCA")).state, "SKIPPED");
  assert.equal(await stageByKind(fixture.incidentId, "RECOMMENDATION"), undefined);
});

test("a replacement stage owner publishes the stored RCA result without replaying the provider", async () => {
  const fixture = await seed();
  await collect(fixture);
  await advance(fixture, "ANALYSIS");
  const original = await claimPipelineStage(prisma);
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let calls = 0;
  const providerFactory = () => mockProvider(() => {
    calls++;
    entered.resolve();
    return reply.promise;
  });
  const dispatch = processPipelineStage(prisma, original, { policy: enabled, providerFactory });
  try {
    await Promise.race([dispatch, entered.promise]);
    assert.equal(calls, 1);
    await prisma.incidentPipelineStage.update({ where: { id: original.id }, data: { availableAt: new Date(0) } });
    await advance(fixture, "RCA", { providerFactory });
    assert.equal((await stageByKind(fixture.incidentId, "RCA")).state, "PROCESSING");
  } finally {
    reply.resolve(validResponse);
    await dispatch;
  }
  assert.equal(calls, 1);
  assert.equal(await stageByKind(fixture.incidentId, "RECOMMENDATION"), undefined);
  assert.equal((await prisma.incidentRootCauseAnalysis.findFirstOrThrow({ where: { evidenceAnalysisId: original.inputId } })).state,
    "COMPLETED");
  await prisma.incidentPipelineStage.update({ where: { id: original.id }, data: { availableAt: new Date(0) } });
  await advance(fixture, "RCA", { providerFactory });
  assert.equal(calls, 1);
  assert.equal((await stageByKind(fixture.incidentId, "RCA")).state, "COMPLETED");
  assert.equal((await stageByKind(fixture.incidentId, "RECOMMENDATION")).state, "PENDING");
  await advance(fixture, "RECOMMENDATION");
});

test("expired internal claims are fenced before and after reassignment and stop at the failure budget", async () => {
  const fixture = await seed();
  await collect(fixture);
  const stale = await claimPipelineStage(prisma);
  await prisma.incidentPipelineStage.update({ where: { id: stale.id }, data: { availableAt: new Date(0) } });
  await processPipelineStage(prisma, stale, { policy: disabled });
  assert.equal(await prisma.incidentEvidenceAnalysis.count({ where: { collectionId: fixture.collectionId } }), 0);
  const replacement = await claimPipelineStage(prisma);
  assert.notEqual(replacement.claimToken, stale.claimToken);
  assert.equal(replacement.failureCount, 1);
  await processPipelineStage(prisma, stale, { policy: disabled });
  await processPipelineStage(prisma, replacement, { policy: { ...disabled, maxFailures: 1 } });
  const failed = await stageByKind(fixture.incidentId, "ANALYSIS");
  assert.equal(failed.failureCode, "stage_retries_exhausted");
  assert.equal(failed.state, "FAILED");
  assert.equal(await prisma.incidentEvidenceAnalysis.count({ where: { collectionId: fixture.collectionId } }), 0);
  assert.equal(await claimPipelineStage(prisma), null);
  assert.equal(await recoverPipelineStage(prisma, failed.id, failed.attempts - 1), false);
  const recoveries = await Promise.all(Array.from({ length: 3 }, () => recoverPipelineStage(prisma, failed.id, failed.attempts)));
  assert.equal(recoveries.filter(Boolean).length, 1);
  const renewed = await advance(fixture, "ANALYSIS", { policy: disabled });
  assert.equal(renewed.failureCount, 0);
  assert.ok(renewed.recoveredAt);
  assert.equal(await recoverPipelineStage(prisma, renewed.id, renewed.attempts), false);
});

test("transient stage failures back off, preserve a safe code and exhaust the retry allowance", async () => {
  const fixture = await seed();
  await collect(fixture);
  const failure = Object.assign(new Error("private driver detail"), { code: "P1017" });
  const policy = { ...disabled, maxFailures: 2 };
  const attempt = async () => {
    const stage = await claimPipelineStage(prisma);
    let interrupted = false;
    await processPipelineStage({
      $transaction(callback, options) {
        if (interrupted) return prisma.$transaction(callback, options);
        interrupted = true;
        throw failure;
      },
    }, stage, { policy });
    return stageByKind(fixture.incidentId, "ANALYSIS");
  };
  const retry = await attempt();
  assert.equal(retry.state, "PENDING");
  assert.equal(retry.failureCount, 1);
  assert.equal(retry.failureCode, "stage_retryable_failure");
  assert.ok(retry.availableAt > new Date());
  await prisma.incidentPipelineStage.update({ where: { id: retry.id }, data: { availableAt: new Date(0) } });
  const failed = await attempt();
  assert.equal(failed.state, "FAILED");
  assert.equal(failed.failureCount, 2);
  assert.equal(failed.failureCode, "stage_retries_exhausted");
  assert.equal(await stageByKind(fixture.incidentId, "RCA"), undefined);
});

test("incompatible stage versions fail permanently without consuming another attempt", async () => {
  const fixture = await seed();
  await collect(fixture);
  const stage = await stageByKind(fixture.incidentId, "ANALYSIS");
  await prisma.incidentPipelineStage.update({ where: { id: stage.id }, data: { version: "0".repeat(64) } });
  await advance(fixture, "ANALYSIS", { policy: disabled });
  const failed = await stageByKind(fixture.incidentId, "ANALYSIS");
  assert.equal(failed.state, "FAILED");
  assert.equal(failed.failureCode, "processing_version_changed");
  assert.equal(failed.availableAt, null);
  assert.equal(await recoverPipelineStage(prisma, failed.id, failed.attempts), false);
  assert.equal(await claimPipelineStage(prisma), null);
});

test("RCA stops dispatch after its failure budget and bounds unsuccessful database reconciliation", async () => {
  const fixture = await seed();
  await collect(fixture);
  await advance(fixture, "ANALYSIS");
  const policy = { ...enabled, maxFailures: 1 };
  let providerInitializations = 0;
  const providerFactory = () => {
    providerInitializations += 1;
    return mockProvider(() => assert.fail("RCA lookup must precede provider dispatch"));
  };
  const connectionFailure = Object.assign(new Error("private driver detail"), { code: "P1017" });
  const unavailable = {
    $queryRaw: prisma.$queryRaw.bind(prisma),
    $transaction: prisma.$transaction.bind(prisma),
    incidentEvidenceAnalysis: { findUniqueOrThrow() { throw connectionFailure; } },
  };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const claimed = await claimPipelineStage(prisma);
    await processPipelineStage(unavailable, claimed, { policy, providerFactory });
    const row = await stageByKind(fixture.incidentId, "RCA");
    assert.equal(row.failureCount, attempt);
    if (attempt < 3) {
      assert.equal(row.state, "PENDING");
      await prisma.incidentPipelineStage.update({ where: { id: row.id }, data: { availableAt: new Date(0) } });
    } else {
      assert.equal(row.state, "UNCERTAIN");
      assert.equal(row.failureCode, "persistence_unknown");
      assert.equal(await recoverPipelineStage(prisma, row.id, row.attempts), false);
    }
  }
  assert.equal(providerInitializations, 1);
  assert.equal(await claimPipelineStage(prisma), null);
});

test("historical incidents remain ineligible after duplicate alerts and manual analysis is preserved", async () => {
  const fixture = await seed({ historical: true });
  assert.equal(fixture.saved.pipelineEligible, false);
  await collect(fixture);
  const manual = await processCollection(prisma, fixture.collectionId);
  await collect(fixture);
  assert.deepEqual(await stages(fixture.incidentId), []);
  assert.deepEqual(await processCollection(prisma, fixture.collectionId), manual);
});
