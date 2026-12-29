import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import test, { after, before } from "node:test";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "../dist/generated/prisma/client.js";
import { createFaultControls, registerRemediationFaultRoutes } from "../../simulator/payment-service/src/faults.js";
import { remediationFixture } from "../fixtures/remediation.js";
import { evaluateMemory, exerciseJobs, exerciseRetrieval } from "../fixtures/memory.js";
import {
  evaluateLifecycle, exerciseAssistedRca, exerciseFallback, exerciseForeignCitation, exerciseMemoryFencing,
  exerciseReuse, exerciseRevalidation, exerciseUncertainRca,
} from "../fixtures/memoryPipeline.js";
import { digest } from "../src/analysis/identity.js";
import { claimEmbedding } from "../src/memory/embeddings.js";
import { compatibleMemory, recordVerifiedMemory } from "../src/memory/verified.js";
import { createAccount } from "../src/dashboard/accounts.js";
import { dashboardRouter } from "../src/dashboard/router.js";
import { EXECUTION_POLICY } from "../src/remediation/executionPolicy.js";
import { runRemediationCommand } from "../src/remediation/executionCommand.js";
import { remediationExecutions } from "../src/remediation/executions.js";
import { recommendRemediation } from "../src/remediation/persistence.js";
import { simulatorControl } from "../src/remediation/simulatorControl.js";

const errorAction = "PROPOSE_DISABLE_SIMULATED_ERROR";
const latencyAction = "PROPOSE_DISABLE_SIMULATED_LATENCY";
const migrationRoot = new URL("../prisma/migrations/", import.meta.url);
const token = "R".repeat(40);
const adminToken = "A".repeat(40);
const env = { PAYMENT_REMEDIATION_TOKEN: token, REMEDIATION_EXECUTION_ENABLED: "true" };
const memoryEnv = { ...env, INCIDENT_MEMORY_ENABLED: "true" };
const memories = executionId => prisma.incidentMemory.findMany({
  where: { executionId }, include: { embeddings: true },
});
let db;
let server;
let pool;
let prisma;

before(async () => {
  const native = process.env.M20_TEST_DATABASE_URL;
  let databaseUrl;
  if (native) {
    const url = new URL(native);
    if (url.protocol !== "postgresql:" || url.host !== "127.0.0.1:55432" ||
        url.pathname !== "/m20_remediation_test" || url.search || url.hash) {
      throw new Error("Expected the disposable native PostgreSQL test database on 127.0.0.1:55432");
    }
    databaseUrl = native;
  } else {
    db = await PGlite.create({ extensions: { vector } });
    const directories = await readdir(migrationRoot, { withFileTypes: true });
    for (const entry of directories.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      await db.exec(await readFile(new URL(entry.name + "/migration.sql", migrationRoot), "utf8"));
    }
    server = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 1 });
    await server.start();
    databaseUrl = "postgresql://postgres@" + server.getServerConn() + "/postgres";
  }
  pool = new pg.Pool({ connectionString: databaseUrl, max: native ? 8 : 1, connectionTimeoutMillis: 5000 });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool), transactionOptions: { maxWait: 8000, timeout: 15000 } });
});

after(async () => {
  await prisma?.$disconnect();
  await pool?.end();
  await server?.stop();
  await db?.close();
});

async function seed(name = "http-errors", overrides, processing) {
  const { rca, snapshot, now, latestFiring } = remediationFixture(name, {
    processing,
    modify(snapshot) {
      snapshot.collectionId = randomUUID();
      snapshot.incidentId = snapshot.incident.id = randomUUID();
    },
  });
  const { evidenceAnalysis, ...report } = rca;
  const { context, ...analysis } = evidenceAnalysis;
  const { incident, ...collection } = context;
  await prisma.incident.create({ data: { ...incident, title: "Synthetic remediation test" } });
  await prisma.alert.create({ data: {
    fingerprint: randomUUID(), alertName: "SyntheticRemediation", currentStatus: "FIRING", startsAt: latestFiring,
    incidents: { create: { incidentId: incident.id } },
  } });
  await prisma.incidentContext.create({ data: collection });
  const storedAnalysis = await prisma.incidentEvidenceAnalysis.create({ data: { ...analysis, id: randomUUID() } });
  const storedRca = await prisma.incidentRootCauseAnalysis.create({ data: {
    ...report, id: randomUUID(), evidenceAnalysisId: storedAnalysis.id,
    requestHash: digest({ evidenceAnalysisId: storedAnalysis.id, requestHash: report.requestHash }),
    provider: "fixture", model: "fixture", configuration: {},
  } });
  const plan = await recommendRemediation(prisma, storedRca.id, overrides, () => now);
  return { plan, now, snapshot, action: name === "latency" ? latencyAction : errorAction };
}

function simulatorMock(initial, action = errorAction, settings = env) {
  const fixture = { now: initial, calls: [], failures: {}, traffic: 40, delay: 1.8, errors: 2, scrapeAgeSeconds: 1 };
  const controls = createFaultControls(() => fixture.now);
  const active = action === errorAction ? "error" : "latency";
  fixture.now -= 65_000;
  controls.set(active, true, 1500);
  fixture.now = initial;
  const client = simulatorControl(settings, async (url, options) => {
    const parsed = new URL(url);
    assert.equal(options.redirect, "error");
    if (parsed.port === "9090") {
      assert.equal(parsed.host, "127.0.0.1:9090");
      assert.equal(parsed.pathname, "/api/v1/query");
      assert.equal(options.headers, undefined);
      if (fixture.failures.metrics) return Response.json({}, { status: 503 });
      const query = parsed.searchParams.get("query");
      const now = Number(parsed.searchParams.get("time"));
      const enabled = controls.observe(active).enabled;
      let value;
      if (query.startsWith("timestamp(")) {
        assert.ok(query.includes(controls.instanceId));
        // Prometheus reports the evaluation time if a comparison is nested in timestamp().
        const marker = /^timestamp\((payment_simulator_instance_info\{[^}]+\})\) and \(\1 == 1\)$/.exec(query);
        value = marker ? now - fixture.scrapeAgeSeconds : now;
      } else if (query.startsWith("min_over_time(")) value = 1;
      else if (query.startsWith("count_over_time(")) value = 4;
      else if (query.startsWith("sum(increase(")) value = fixture.traffic;
      else if (query.startsWith("sum(rate(")) value = enabled ? fixture.errors : fixture.residualErrors ?? 0;
      else if (query.startsWith("histogram_quantile(")) value = enabled ? fixture.delay : 0.2;
      else assert.fail("Unexpected Prometheus expression");
      return Response.json({ status: "success", data: { resultType: "vector", result: [{ value: [now, String(value)] }] } });
    }
    assert.equal(parsed.host, "127.0.0.1:5001");
    assert.equal(parsed.pathname, "/api/remediation/faults/" + active);
    assert.equal(options.headers.authorization, "Bearer " + token);
    fixture.calls.push(options.method);
    if (options.method === "GET") {
      if (fixture.failures.readback && fixture.calls.includes("POST")) return Response.json({}, { status: 503 });
      return Response.json(controls.observe(active));
    }
    const body = JSON.parse(options.body);
    assert.deepEqual(Object.keys(body).sort(), ["enabled", "executionId", "expectedInstance", "expectedRevision", "validUntil"]);
    assert.equal(body.enabled, false);
    await fixture.beforePost?.();
    if (fixture.failures.crash) throw new Error("Transport aborted");
    if (fixture.failures.race) controls.set(active, true, 1700);
    const result = controls.disable(active, body);
    if (fixture.failures.timeout) {
      return new Promise((_resolve, reject) => options.signal.addEventListener("abort", reject, { once: true }));
    }
    await fixture.afterPost?.();
    return Response.json(result.observation ?? {}, { status: result.status });
  });
  return { ...fixture, fixture, client, controls, active, clock: () => fixture.now };
}

async function approved(input, mock, executor = remediationExecutions(prisma, mock.client, mock.clock)) {
  const requested = await executor.request(input.plan.id, input.action, "requester");
  const row = await executor.approve(requested.id, requested.approvalDigest, "owner");
  assert.equal(row.state, "APPROVED");
  return { executor, row };
}

function posts(mock) {
  return mock.calls.filter((method) => method === "POST").length;
}

async function capture(name) {
  const { executor, pending } = await pendingRecovery(name);
  await executor.reconcile(pending.id, "observer");
  return (await memories(pending.id))[0];
}

if (process.env.MEMORY_EVALUATE === "true") {
  test("offline MiniLM retrieval evaluation", async () => evaluateMemory(prisma, capture));
  test("offline incident lifecycle from duplicate alerts to recovery, embedding and a new approval",
    async () => evaluateLifecycle(prisma, now => simulatorMock(now, errorAction, memoryEnv)));
}
test("memory jobs fence duplicate workers, retry failures and recover after interrupted publication",
  async () => exerciseJobs(prisma, capture));
test("hybrid search verifies evidence, ranks deterministically and audits failures and exclusions",
  async () => exerciseRetrieval(prisma, capture));
test("pipeline fences retrieval and reuses only verified history with new current citations and no execution",
  async () => exerciseReuse(prisma, capture));
test("pipeline supplies a bounded historical comparison and charges only the assisted provider request",
  async () => exerciseAssistedRca(prisma, capture));
test("novel, conflicting and invalidated matches follow the standard provider path",
  async () => exerciseFallback(prisma, capture));
test("invalidation and owner loss after RAG dispatch cannot change identity or refund uncertain attempts",
  async () => exerciseUncertainRca(prisma, capture));
test("retrieval errors, stale evidence and invalidation at quota admission fall back to fresh RCA",
  async () => exerciseRevalidation(prisma, capture));
test("a crashed retrieval owner cannot publish and an obsolete plan cannot justify reuse",
  async () => exerciseMemoryFencing(prisma, capture));
test("an assisted provider returning historical citations incurs quota but cannot produce a plan",
  async () => exerciseForeignCitation(prisma, capture));

test("memory reads distinguish matching from reuse and expose only bounded historical facts", async t => {
  const app = express();
  app.use(dashboardRouter(prisma, { token: adminToken, users: "", mutationsEnabled: false, requireAccounts: false }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const read = async path => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + path,
      { headers: { authorization: "Bearer " + adminToken } });
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.doesNotMatch(body, /claimToken|contentHash|queryHash|approvalDigest|simulatorInstance|operator|INJECTION_CANARY/);
    return JSON.parse(body);
  };
  const initial = await read("/memory");
  await exerciseReuse(prisma, capture);
  const page = await read("/memory?q=5XX&limit=8");
  assert.ok(page.items.length && page.items.length <= 8);
  assert.equal(page.stats.avoided, initial.stats.avoided + 1);
  assert.equal(page.stats.exact, initial.stats.exact + 1);
  assert.equal(page.stats.invalidated, initial.stats.invalidated + 1);
  const reused = await prisma.incidentRootCauseAnalysis.findFirstOrThrow({
    where: { assessmentMode: "REUSED" }, orderBy: { createdAt: "desc" },
    select: { memoryId: true, evidenceAnalysis: { select: { context: { select: { incidentId: true } } } } },
  });
  const incidentId = reused.evidenceAnalysis.context.incidentId;
  const path = "/incidents/" + incidentId;
  const [memory] = (await read("/memory?q=" + reused.memoryId)).items;
  assert.equal(memory.invalidated, true);
  assert.equal(memory.metric, "5xx_per_second");
  assert.ok(memory.before > memory.threshold && memory.after <= memory.threshold && memory.requests > 0);
  assert.ok(memory.validation.length && memory.sources.includes("logs"));
  const [search] = (await read(path + "/memory")).searches;
  assert.equal(search.mode, "REUSED");
  assert.equal(search.memoryId, memory.id);
  const [report] = (await read(path + "/reports")).items;
  assert.equal(report.assessmentMode, "REUSED");
  assert.equal(report.memoryId, memory.id);
  assert.ok(search.candidates.some(c => c.id === memory.id && c.fingerprint && c.score > 0));
  assert.ok((await read(path + "/timeline")).items.some(item => item.type === "RETRIEVAL"));
  const [plan] = (await read("/plans?incidentId=" + incidentId)).items;
  assert.equal(plan.assessmentMode, "REUSED");
  assert.equal(plan.memoryId, memory.id);
  assert.equal((await read("/incidents/" + memory.incidentId + "/memory")).searches.length, 0);
  assert.equal((await read("/memory?q=%25")).total, 0);
});

test("applies both catalog actions with exact approval and independently verifies fresh recovery", async () => {
  for (const name of ["http-errors", "latency"]) {
    const input = await seed(name);
    const mock = simulatorMock(input.now, input.action);
    const { executor, row } = await approved(input, mock);
    const latest = await executor.execute(row.id, "executor");
    assert.equal(latest.state, "APPLIED");
    assert.equal(latest.outcome.application, "CONFIRMED");
    assert.equal(latest.outcome.recovery.status, "PENDING_WINDOW");
    assert.equal(latest.preAction.payments.status, "SYMPTOM_PRESENT");
    assert.equal(latest.preAction.fault.revision, row.faultRevision);
    assert.equal((await executor.request(input.plan.id, input.action, "other")).id, row.id);
    assert.equal((await executor.execute(row.id, "executor")).state, "APPLIED");
    mock.fixture.now += 90_000;
    const confirmed = await executor.reconcile(row.id, "observer");
    assert.equal(confirmed.outcome.recovery.status, "SYMPTOM_BELOW_THRESHOLD");
    assert.deepEqual(await memories(row.id), []);
    const status = await executor.status(row.id);
    assert.deepEqual(status.events.map(({ type }) => type), ["REQUESTED", "APPROVED", "EXECUTING", "APPLIED", "RECONCILED"]);
    assert.deepEqual(status.events.map(({ operator }) => operator), ["requester", "owner", "executor", "executor", "observer"]);
    assert.equal(status.approvedBy, "owner");
    assert.equal(posts(mock), 1);
    if (name === "latency") {
      const lines = [];
      const exitCode = await runRemediationCommand(["status", row.id], {
        database: async () => ({ prisma }), write: (line) => lines.push(line),
      });
      assert.equal(exitCode, 0);
      const output = JSON.parse(lines[0]);
      assert.equal(output.state, "APPLIED");
      assert.equal(output.events.length, 5);
      assert.equal(typeof output.events[0].id, "string");
    }
    const stored = await prisma.incidentRemediationPlan.findUnique({ where: { id: input.plan.id } });
    assert.deepEqual(stored, input.plan);
    const incident = await prisma.incident.findUnique({ where: { id: input.snapshot.incidentId } });
    assert.equal(incident.status, "FIRING");
  }
});

async function pendingRecovery(name = "http-errors") {
  const input = await seed(name);
  const mock = simulatorMock(input.now, input.action, memoryEnv);
  const { executor, row } = await approved(input, mock);
  const pending = await executor.execute(row.id, "executor");
  assert.equal(pending.outcome.recovery.status, "PENDING_WINDOW");
  assert.deepEqual(await memories(row.id), []);
  mock.fixture.now += 90_000;
  return { input, mock, executor, pending };
}

test("verified memory links both corrections, projects only safe observations and deduplicates by execution", async () => {
  const fingerprints = [];
  for (const name of ["http-errors", "latency", "http-errors"]) {
    const { input, mock, executor, pending } = await pendingRecovery(name);
    const { id } = pending;
    const row = await executor.reconcile(id, "observer");
    const event = (await executor.status(id)).events.at(-1);
    const saved = await memories(id);
    assert.equal(saved.length, 1);
    const [memory] = saved;
    assert.equal(memory.recoveryEventId, event.id);
    assert.equal(memory.incidentId, input.snapshot.incidentId);
    assert.equal(memory.collectionId, input.snapshot.collectionId);
    assert.equal(memory.evidenceAnalysisId, input.plan.inputState.evidence.id);
    assert.equal(memory.rootCauseAnalysisId, input.plan.rootCauseAnalysisId);
    assert.equal(memory.planId, input.plan.id);
    assert.equal(memory.procedure.action, input.action);
    assert.equal(memory.recovery.after.requests, 40);
    assert.ok(memory.findings.before.value > memory.symptoms.threshold);
    assert.ok(memory.recovery.after.value <= memory.symptoms.threshold);
    assert.equal(memory.findings.causalStatus, "UNCONFIRMED");
    assert.doesNotMatch(JSON.stringify(memory, (_, v) => typeof v === "bigint" ? String(v) : v),
      /Synthetic remediation|requester|observer|Bearer|http:|simulatorInstance|approvalDigest|evidenceMap/);
    assert.equal(memory.embeddings[0].state, "PENDING");
    assert.equal(memory.embeddings[0].inputHash, memory.contentHash);
    fingerprints.push(memory.fingerprint);
    await Promise.all([1, 2].map(() => prisma.$transaction(tx => recordVerifiedMemory(tx, row, event, "local"))));
    assert.deepEqual(await memories(id), saved);
    assert.equal(posts(mock), 1);
  }
  assert.equal(fingerprints[0], fingerprints[2]);
  assert.notEqual(fingerprints[0], fingerprints[1]);
});

test("recovery rollback leaves no orphan and a fresh reconciler can retry without another dispatch", async () => {
  const { mock, pending } = await pendingRecovery();
  const { id } = pending;
  const crash = {
    incidentRemediationExecution: prisma.incidentRemediationExecution,
    $transaction: work => prisma.$transaction(async tx => {
      await work(tx);
      assert.equal(await tx.incidentMemoryEmbedding.count({ where: { memory: { executionId: id } } }), 1);
      throw new Error("interrupted before commit");
    }),
  };
  await assert.rejects(remediationExecutions(crash, mock.client, mock.clock).reconcile(id, "observer"),
    /interrupted before commit/);
  assert.deepEqual(await memories(id), []);
  const restarted = remediationExecutions(prisma, mock.client, mock.clock);
  const status = await restarted.status(id);
  assert.equal(status.version, pending.version);
  assert.equal(status.events.at(-1).type, "APPLIED");
  await restarted.reconcile(id, "observer");
  const [memory] = await memories(id);
  const now = memory.embeddings[0].availableAt;
  const claims = await Promise.all([1, 2].map(() => claimEmbedding(prisma, memory.id, "local", now)));
  assert.equal(claims.filter(Boolean).length, 1);
  const first = claims.find(Boolean);
  const second = await claimEmbedding(prisma, memory.id, "local", first.leaseExpiresAt);
  assert.notEqual(second.claimToken, first.claimToken);
  const third = await claimEmbedding(prisma, memory.id, "local", second.leaseExpiresAt);
  assert.equal(await claimEmbedding(prisma, memory.id, "local", third.leaseExpiresAt), null);
  const [after] = await memories(id);
  assert.equal(after.embeddings[0].state, "FAILED");
  assert.equal(after.contentHash, memory.contentHash);
  assert.equal(posts(mock), 1);
});

test("a confirmed change with continuing errors under traffic does not create memory or an embedding", async () => {
  const { executor, mock, pending } = await pendingRecovery();
  mock.fixture.residualErrors = 1.5;
  const result = await executor.reconcile(pending.id, "observer");
  assert.equal(result.outcome.application, "CONFIRMED");
  assert.equal(result.outcome.recovery.status, "SYMPTOM_PRESENT");
  assert.ok(result.outcome.recovery.requests >= EXECUTION_POLICY.minimumRequests);
  assert.deepEqual(await memories(pending.id), []);
  assert.equal(await prisma.incidentMemoryEmbedding.count({ where: { memory: { executionId: pending.id } } }), 0);
});

test("stale or unsupported evidence and inconsistent traffic cannot promote a verified status alone", async () => {
  for (const mode of ["stale", "service", "traffic", "window", "threshold", "scrape"]) {
    const { input, mock, pending } = await pendingRecovery();
    if (mode === "stale") mock.fixture.now += EXECUTION_POLICY.maximumEvidenceAgeMs;
    if (mode === "service") await prisma.incident.update({
      where: { id: input.snapshot.incidentId }, data: { service: "unsupported" },
    });
    const client = {
      ...mock.client,
      async observePayments(...args) {
        const sample = await mock.client.observePayments(...args);
        if (mode === "traffic") sample.requests = 0;
        if (mode === "window") sample.windowStart = input.now;
        if (mode === "threshold") sample.value = 5;
        if (mode === "scrape") sample.scrapedAt = input.now;
        return sample;
      },
    };
    const row = await remediationExecutions(prisma, client, mock.clock).reconcile(pending.id, "operator");
    assert.equal(row.outcome.recovery.status, "SYMPTOM_BELOW_THRESHOLD");
    assert.deepEqual(await memories(row.id), []);
  }
});

test("historical rows and retrievals are immutable, incompatible versions and invalidations cannot be claimed", async () => {
  const { executor, pending } = await pendingRecovery();
  await executor.reconcile(pending.id, "observer");
  const [memory] = await memories(pending.id);
  const { id, embeddings, ...data } = memory;
  const newer = await prisma.incidentMemory.create({ data: { ...data, schemaVersion: 2 } });
  const active = () => prisma.incidentMemory.findMany({
    where: { ...compatibleMemory("local"), executionId: pending.id }, select: { id: true },
  });
  assert.deepEqual(await active(), [{ id }]);
  assert.notEqual(newer.id, id);
  await prisma.incidentMemoryRetrieval.create({ data: {
    memoryId: id, queryAnalysisId: memory.evidenceAnalysisId, requestId: randomUUID(),
    queryHash: digest("synthetic"), retrieverVersion: "fixture", rank: 1, score: 0.9,
  } });
  await prisma.incidentMemoryInvalidation.create({ data: { memoryId: id, reason: "OBSOLETE", operator: "owner" } });
  assert.deepEqual(await active(), []);
  assert.equal(await claimEmbedding(prisma, id, "local", embeddings[0].availableAt), null);
  for (const sql of [
    'UPDATE "IncidentMemory" SET "findings" = NULL WHERE id = $1',
    'DELETE FROM "IncidentMemory" WHERE id = $1',
    'DELETE FROM "IncidentMemoryInvalidation" WHERE "memoryId" = $1',
    'DELETE FROM "IncidentMemoryRetrieval" WHERE "memoryId" = $1',
  ]) await assert.rejects((db ?? pool).query(sql, [id]), { code: "23514" });
  const vector = await (db ?? pool).query("SELECT vector_dims('[1,2,3]'::vector) AS dims");
  assert.equal(vector.rows[0].dims, 3);
});

test("pgvector upgrade preserves an older execution chain and audit without automatic backfill", async () => {
  const input = await seed();
  const mock = simulatorMock(input.now);
  const executor = remediationExecutions(prisma, mock.client, mock.clock);
  const row = await executor.request(input.plan.id, input.action, "requester");
  const client = db ?? await pool.connect();
  const exec = sql => db ? db.exec(sql) : client.query(sql);
  const migration = "20261228120000_verified_incident_memory";
  const directories = (await readdir(migrationRoot, { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  const apply = async name => {
    const sql = await readFile(new URL(name + "/migration.sql", migrationRoot), "utf8");
    // Keep the entire scratch schema inside one transaction for automatic rollback.
    await exec(sql.replace(/^BEGIN;\s*/, "").replace(/COMMIT;\s*$/, ""));
  };
  const chain = [
    ["Incident", input.snapshot.incidentId], ["IncidentContext", input.snapshot.collectionId, "collectionId"],
    ["IncidentEvidenceAnalysis", input.plan.inputState.evidence.id],
    ["IncidentRootCauseAnalysis", input.plan.rootCauseAnalysisId], ["IncidentRemediationPlan", input.plan.id],
    ["IncidentRemediationExecution", row.id], ["IncidentRemediationExecutionEvent", row.id, "executionId"],
  ];
  async function records() {
    const results = [];
    for (const [table] of chain) {
      results.push((await client.query('SELECT to_jsonb(t) AS record FROM "' + table + '" t')).rows);
    }
    return results;
  }
  try {
    await exec("BEGIN; CREATE SCHEMA memory_upgrade; SET LOCAL search_path = memory_upgrade, public");
    for (const name of directories.filter(name => name < migration)) await apply(name);
    for (const [table, id, column = "id"] of chain) {
      await client.query(`INSERT INTO "${table}" SELECT (jsonb_populate_record(NULL::"${table}", to_jsonb(t))).*
        FROM public."${table}" t WHERE "${column}" = $1`, [id]);
    }
    const before = await records();
    assert.ok(before.every(rows => rows.length === 1));
    await apply(migration);
    assert.deepEqual(await records(), before);
    for (const name of directories.filter(name => name > migration)) await apply(name);
    const upgraded = await records();
    const rca = chain.findIndex(([table]) => table === "IncidentRootCauseAnalysis");
    const expected = structuredClone(before);
    Object.assign(expected[rca][0].record, {
      assessmentMode: "FRESH", memorySearchId: null, memoryId: null, memoryHash: null,
    });
    assert.deepEqual(upgraded, expected);
    assert.deepEqual((await client.query('SELECT "requestId" FROM "IncidentMemorySearch"')).rows, []);
    assert.deepEqual((await client.query('SELECT id FROM "IncidentMemory"')).rows, []);
  } finally {
    await exec("ROLLBACK");
    if (!db) client.release();
  }
});

test("resolution after dispatch permits historical verification but never reopens the incident", async () => {
  const { input, executor, pending } = await pendingRecovery();
  const incidentId = input.snapshot.incidentId;
  const resolvedAt = new Date(input.now + 30_000);
  await prisma.alert.updateMany({
    where: { incidents: { some: { incidentId } } }, data: { currentStatus: "RESOLVED", endsAt: resolvedAt },
  });
  await prisma.incident.update({ where: { id: incidentId }, data: { status: "RESOLVED", resolvedAt } });
  await executor.reconcile(pending.id, "observer");
  const [memory] = await memories(pending.id);
  assert.equal(memory.incidentId, incidentId);
  assert.equal((await prisma.incident.findUnique({ where: { id: incidentId } })).status, "RESOLVED");
  const prior = (await executor.status(pending.id)).events.find(event => event.type === "APPLIED");
  await assert.rejects((db ?? pool).query(`
    INSERT INTO "IncidentMemory"
    SELECT (jsonb_populate_record(m, jsonb_build_object(
      'id', $2::uuid, 'schemaVersion', 2, 'recoveryEventId', $3::bigint))).*
    FROM "IncidentMemory" m WHERE id = $1
  `, [memory.id, randomUUID(), String(prior.id)]), { code: "23514", message: "Invalid incident memory origin" });
});

test("rejects malicious inputs and wrong digests, supports rejection and disables execution by default", async () => {
  const input = await seed();
  const mock = simulatorMock(input.now, errorAction, { PAYMENT_REMEDIATION_TOKEN: token });
  const executor = remediationExecutions(prisma, mock.client, mock.clock);
  await assert.rejects(executor.request(input.plan.id, "INVESTIGATE_HTTP_ERRORS", "owner"), /UNSUPPORTED_ACTION/);
  await assert.rejects(executor.request(input.plan.id, "https://example.com/", "owner"), /UNSUPPORTED_ACTION/);
  await assert.rejects(executor.request(input.plan.id, "__proto__", "owner"), /UNSUPPORTED_ACTION/);
  await assert.rejects(executor.request(input.plan.id, input.action, "owner\nforged"), /INVALID_OPERATOR/);
  await assert.rejects(executor.status("https://example.com/"), /INVALID_EXECUTION_ID/);
  assert.throws(() => simulatorControl({ REMEDIATION_TARGET_PROFILE: "http://example.com" }), /INVALID_TARGET_PROFILE/);
  assert.equal(mock.calls.length, 0);
  const requested = await executor.request(input.plan.id, input.action, "requester");
  await assert.rejects(executor.approve(requested.id, "a".repeat(64), "owner"), /APPROVAL_DIGEST_MISMATCH/);
  await executor.approve(requested.id, requested.approvalDigest, "owner");
  await assert.rejects(executor.execute(requested.id, "owner"), /EXECUTION_DISABLED/);
  assert.equal((await executor.reject(requested.id, "owner")).state, "REJECTED");
  assert.equal((await executor.approve(requested.id, requested.approvalDigest, "other")).state, "REJECTED");
  assert.equal((await executor.execute(requested.id, "owner")).state, "REJECTED");
  assert.equal(posts(mock), 0);
});

test("expires an approval without dispatch and rejects later plans, stale, revised and resolved evidence", async () => {
  for (const scenario of ["expired approval", "stale evidence", "revised evidence", "resolved incident", "superseded plan"]) {
    const input = await seed();
    const mock = simulatorMock(input.now);
    const { executor, row } = await approved(input, mock);
    if (scenario === "expired approval") mock.fixture.now = row.expiresAt.getTime();
    if (scenario === "stale evidence") mock.fixture.now += 16 * 60_000;
    if (scenario === "revised evidence") {
      await prisma.incidentContext.update({
        where: { collectionId: input.snapshot.collectionId },
        data: { logsData: { ...input.snapshot.logsData, testRevision: true } },
      });
    }
    if (scenario === "resolved incident") {
      await prisma.incident.update({
        where: { id: input.snapshot.incidentId }, data: { status: "RESOLVED", resolvedAt: new Date(input.now) },
      });
    }
    if (scenario === "superseded plan") {
      await recommendRemediation(prisma, input.plan.rootCauseAnalysisId, { maxRecommendations: 6 }, mock.clock);
    }
    const result = await executor.execute(row.id, "owner");
    assert.equal(result.state, scenario.includes("expired") || scenario.includes("stale") ? "EXPIRED" : "BLOCKED");
    if (scenario === "stale evidence") {
      const stale = await seed();
      await assert.rejects(executor.request(stale.plan.id, errorAction, "requester"), /EVIDENCE_STALE_OR_FUTURE/);
    }
    assert.equal(posts(mock), 0);
  }
});

test("fails closed for conflicting or truncated evidence and faults activated after corroboration", async () => {
  for (const [name, processing] of [["contradictory", undefined], ["http-errors", { maxFindings: 1 }]]) {
    const input = await seed(name, undefined, processing);
    const mock = simulatorMock(input.now);
    const executor = remediationExecutions(prisma, mock.client, mock.clock);
    await assert.rejects(executor.request(input.plan.id, input.action, "requester"), /INELIGIBLE|STALE/);
    assert.equal(mock.calls.length, 0);
  }
  const input = await seed();
  const mock = simulatorMock(input.now);
  mock.controls.set("error", true);
  const executor = remediationExecutions(prisma, mock.client, mock.clock);
  await assert.rejects(executor.request(input.plan.id, errorAction, "requester"), /FAULT_DOES_NOT_MATCH_EVIDENCE/);
});

test("holds an approval when fresh matching Prometheus observations are unavailable", async () => {
  const input = await seed();
  const mock = simulatorMock(input.now);
  const { executor, row } = await approved(input, mock);
  mock.failures.metrics = true;
  await assert.rejects(executor.execute(row.id, "executor"), /LIVE_SYMPTOM_UNVERIFIED/);
  assert.equal((await executor.status(row.id)).state, "APPROVED");
  mock.failures.metrics = false;
  mock.fixture.traffic = 0;
  await assert.rejects(executor.execute(row.id, "executor"), /LIVE_SYMPTOM_UNVERIFIED/);
  assert.equal(posts(mock), 0);
});

test("uses the simulator marker's scrape time rather than the Prometheus evaluation time", async () => {
  const input = await seed();
  const mock = simulatorMock(input.now);
  const { executor, row } = await approved(input, mock);
  mock.fixture.scrapeAgeSeconds = EXECUTION_POLICY.maximumScrapeAgeMs / 1000 + 1;
  await assert.rejects(executor.execute(row.id, "executor"), /LIVE_SYMPTOM_UNVERIFIED/);
  assert.equal((await executor.status(row.id)).state, "APPROVED");
  assert.equal(posts(mock), 0);
});

test("blocks target revision changes before dispatch and at the simulator comparison", async () => {
  for (const raceOnly of [false, true]) {
    const input = await seed();
    const mock = simulatorMock(input.now);
    const { executor, row } = await approved(input, mock);
    if (raceOnly) mock.failures.race = true;
    else mock.controls.set("error", true);
    const result = await executor.execute(row.id, "executor");
    assert.equal(result.state, "BLOCKED");
    assert.equal(result.outcome.code, "FAULT_REVISION_CONFLICT");
    assert.equal(mock.controls.observe("error").enabled, true);
    assert.equal(posts(mock), Number(raceOnly));
  }
});

test("deduplicates concurrent requests and approvals and reserves one action across the target", async () => {
  const input = await seed();
  const competing = await seed();
  const mock = simulatorMock(input.now);
  const executor = remediationExecutions(prisma, mock.client, mock.clock);
  const requests = await Promise.all(["first", "second"].map((operator) =>
    executor.request(input.plan.id, errorAction, operator)));
  assert.equal(requests[0].id, requests[1].id);
  await assert.rejects(executor.approve(requests[0].id, requests[0].approvalDigest,
    requests[0].requestedBy.toUpperCase()), /SELF_APPROVAL/);
  const approvals = await Promise.all(["reviewer1", "reviewer2"].map((operator) =>
    executor.approve(requests[0].id, requests[0].approvalDigest, operator)));
  assert.equal(approvals[0].approvedBy, approvals[1].approvedBy);
  const other = await approved(competing, mock, executor);
  let release;
  let started;
  const pending = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { started = resolve; });
  mock.fixture.beforePost = async () => { started(); await pending; };
  const first = executor.execute(requests[0].id, "executor");
  try {
    await Promise.race([entered, first.then(() => assert.fail("Expected dispatch"))]);
    const duplicate = await executor.execute(requests[0].id, "executor");
    assert.equal(duplicate.state, "EXECUTING");
    await assert.rejects(executor.execute(other.row.id, "executor"), /TARGET_BUSY_OR_CONCURRENT_CHANGE/);
    assert.equal(await prisma.incidentRemediationExecutionEvent.count({
      where: { executionId: other.row.id, type: "EXECUTING" },
    }), 0);
  } finally {
    release();
    await first;
  }
  assert.equal(posts(mock), 1);
});

test("records timeout, readback failure and crash recovery without replaying the action", async () => {
  for (const failure of ["timeout", "readback", "persistence"]) {
    const input = await seed();
    const mock = simulatorMock(input.now);
    let failCommit = false;
    const failingPrisma = {
      incidentRemediationExecution: prisma.incidentRemediationExecution,
      $transaction: (...args) => failCommit
        ? Promise.reject(new Error("Simulated result persistence failure")) : prisma.$transaction(...args),
    };
    if (failure === "persistence") {
      mock.fixture.afterPost = () => { failCommit = true; };
    } else mock.failures[failure] = true;
    const { executor, row } = await approved(input, mock, remediationExecutions(failingPrisma, mock.client, mock.clock));
    if (failure === "persistence") {
      await assert.rejects(executor.execute(row.id, "executor"), /persistence failure/);
      failCommit = false;
      assert.equal((await executor.status(row.id)).state, "EXECUTING");
      await assert.rejects(executor.reconcile(row.id, "observer"), /DISPATCH_STILL_ACTIVE/);
    } else {
      const result = await executor.execute(row.id, "executor");
      assert.equal(result.state, "UNCERTAIN");
      assert.equal(result.outcome.code, failure === "timeout" ? "SIMULATOR_TIMEOUT" : "SIMULATOR_UNAVAILABLE");
      assert.equal(result.outcome.application, failure === "timeout" ? "UNKNOWN" : "ACKNOWLEDGED");
    }
    mock.failures.readback = false;
    mock.fixture.now += 90_000;
    assert.equal((await executor.reconcile(row.id, "observer")).state, "APPLIED");
    assert.equal(posts(mock), 1);
  }
});

test("concurrent remediation reconciliation and a lost commit acknowledgement reuse the single audit outcome", async () => {
  const input = await seed();
  const mock = simulatorMock(input.now, input.action, memoryEnv);
  const { executor, row } = await approved(input, mock);
  await executor.execute(row.id, "executor");
  mock.fixture.now += 90_000;

  const bothReading = Promise.withResolvers();
  let readers = 0;
  const client = {
    ...mock.client,
    async observePayments(...args) {
      if (++readers === 2) bothReading.resolve();
      await bothReading.promise;
      return mock.client.observePayments(...args);
    },
  };
  const interrupted = {
    incidentRemediationExecution: prisma.incidentRemediationExecution,
    async $transaction(...args) {
      await prisma.$transaction(...args);
      throw new Error("Lost acknowledgement after reconciliation commit");
    },
  };
  const [first, second] = await Promise.all([
    remediationExecutions(interrupted, client, mock.clock).reconcile(row.id, "observer"),
    remediationExecutions(prisma, client, mock.clock).reconcile(row.id, "observer"),
  ]);
  assert.equal(first.version, second.version);
  assert.equal(first.outcome.recovery.status, "SYMPTOM_BELOW_THRESHOLD");
  assert.equal((await executor.status(row.id)).events.filter(({ type }) => type === "RECONCILED").length, 1);
  const saved = await memories(row.id);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].embeddings.length, 1);
  await executor.reconcile(row.id, "observer");
  assert.deepEqual(await memories(row.id), saved);
  assert.equal(posts(mock), 1);
});

test("records no effect only after the unchanged target observes the deadline and no recovery without traffic", async () => {
  const first = await seed();
  const lost = simulatorMock(first.now, first.action, memoryEnv);
  lost.failures.crash = true;
  const { executor, row } = await approved(first, lost);
  assert.equal((await executor.execute(row.id, "executor")).state, "UNCERTAIN");
  assert.equal((await executor.reconcile(row.id, "observer")).state, "UNCERTAIN");
  assert.deepEqual(await memories(row.id), []);
  lost.fixture.now += EXECUTION_POLICY.dispatchWindowMs;
  assert.equal((await executor.reconcile(row.id, "observer")).outcome.application, "NOT_APPLIED");
  assert.equal(posts(lost), 1);
  assert.deepEqual(await memories(row.id), []);

  const second = await seed();
  const mock = simulatorMock(second.now, second.action, memoryEnv);
  const next = await approved(second, mock);
  await next.executor.execute(next.row.id, "executor");
  mock.fixture.now += 90_000;
  mock.failures.metrics = true;
  assert.equal((await next.executor.reconcile(next.row.id, "observer")).outcome.recovery.status, "METRICS_UNAVAILABLE");
  mock.failures.metrics = false;
  mock.fixture.traffic = 0;
  const result = await next.executor.reconcile(next.row.id, "observer");
  assert.equal(result.state, "APPLIED");
  assert.equal(result.outcome.recovery.status, "INSUFFICIENT_TRAFFIC");
  assert.deepEqual(await memories(next.row.id), []);
  assert.equal(posts(mock), 1);
});

test("enforces the original plan check, execution transitions, and append-only audit history in PostgreSQL", async () => {
  const input = await seed();
  const mock = simulatorMock(input.now);
  const { row } = await approved(input, mock);
  for (const [statement, values] of [
    ['UPDATE "IncidentRemediationPlan" SET "executionAllowed" = true WHERE "id" = $1', [input.plan.id]],
    ['UPDATE "IncidentRemediationExecution" SET "state" = \'REQUESTED\', "version" = 2 WHERE "id" = $1', [row.id]],
    ['UPDATE "IncidentRemediationExecution" SET "faultRevision" = $2, "version" = 2 WHERE "id" = $1', [row.id, randomUUID()]],
    ['UPDATE "IncidentRemediationExecutionEvent" SET "operator" = \'forged\' WHERE "executionId" = $1', [row.id]],
    ['DELETE FROM "IncidentRemediationExecutionEvent" WHERE "executionId" = $1', [row.id]],
  ]) await assert.rejects((db ?? pool).query(statement, values), { code: "23514" });
  assert.equal(await prisma.incidentRemediationExecutionEvent.count({ where: { executionId: row.id } }), 2);
});

test("simulator control authenticates the scoped route and invalidates revisions even for same-state manual writes", () => {
  let now = 1_000_000;
  const controls = createFaultControls(() => now);
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); },
  };
  const admin = registerRemediationFaultRoutes(app, (_req, _res, next) => next(), controls, {
    PAYMENT_REMEDIATION_TOKEN: token, PAYMENT_FAULT_ADMIN_TOKEN: adminToken,
  });
  const invoke = (handlers, credential, body, result = {}) => {
    const req = { body, get: () => credential && "Bearer " + credential };
    const res = { set() {}, sendStatus(status) { result.status = status; }, json(data) { result.data = data; } };
    let index = 0;
    function next() {
      if (index < handlers.length) handlers[index++](req, res, next);
    }
    next();
    return result;
  };
  const get = routes.get("GET /api/remediation/faults/latency");
  const post = routes.get("POST /api/remediation/faults/latency");
  controls.set("latency", true, 2000);
  const original = invoke(get, token).data;
  assert.equal(invoke(get, null).status, 401);
  assert.equal(invoke(post, adminToken).status, 401);
  assert.equal(invoke([admin], token).status, 401);
  const attempt = { enabled: false, expectedRevision: original.revision, expectedInstance: original.instanceId,
    executionId: "b".repeat(64), validUntil: now + 1000 };
  assert.equal(invoke(post, token, { ...attempt, enabled: true }).status, 400);
  assert.equal(invoke(post, token, { ...attempt, delayMs: 500 }).status, 400);
  controls.set("latency", true, 2000);
  assert.equal(invoke(post, token, attempt).status, 409);
  const replacement = { ...attempt, expectedRevision: controls.observe("latency").revision };
  now = attempt.validUntil;
  assert.equal(invoke(post, token, replacement).status, 410);
  const applied = invoke(post, token, { ...replacement, validUntil: now + 1000 }).data;
  assert.equal(applied.enabled, false);
  assert.equal(applied.delayMs, 0);
  assert.equal(applied.lastExecutionId, attempt.executionId);
  assert.equal(invoke(post, token, { ...replacement, validUntil: now + 1000 }).status, 409);
});

async function dashboard(t, mock) {
  const password = randomUUID();
  const roles = { alice: "operator", bob: "approver", carol: "viewer" };
  const users = await Promise.all(Object.entries(roles).map(([name, role]) => createAccount(name, role, password)));
  const app = express();
  app.use("/api/v1/dashboard", dashboardRouter(prisma, {
    token: adminToken, controller: mock.client, clock: mock.clock, users: JSON.stringify(users), mutationsEnabled: true,
  }));
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => listener.close());
  const base = "http://127.0.0.1:" + listener.address().port + "/api/v1/dashboard";
  async function login(username) {
    const headers = {
      Authorization: "Bearer " + adminToken, "Content-Type": "application/json", "X-Dashboard-CSRF": "login",
    };
    const session = await fetch(base + "/login", {
      method: "POST", headers, body: JSON.stringify({ username, password }),
    });
    assert.equal(session.status, 200);
    headers.Cookie = session.headers.get("set-cookie").split(";")[0];
    headers["X-Dashboard-CSRF"] = (await session.json()).csrfToken;
    headers["X-Operator"] = "forged";
    return async (path, body, status = 200) => {
      const response = await fetch(base + "/executions" + path, {
        method: body ? "POST" : "GET", headers, body: JSON.stringify(body),
      });
      const data = await response.json();
      assert.equal(response.status, status, path + " " + data.code);
      return data;
    };
  }
  return { operator: await login("alice"), approver: await login("bob"), viewer: await login("carol") };
}

const review = ({ approvalDigest, version }) => ({ approvalDigest, version });

test("dashboard enforces roles, exact reviews and separate dispatch, then reconciles without replay", async t => {
  const { plan, action, now, snapshot } = await seed();
  const mock = simulatorMock(now);
  const { operator, approver, viewer } = await dashboard(t, mock);
  const request = { planId: plan.id, action };
  await viewer("", request, 403);
  await approver("", request, 403);
  await operator("", { ...request, operator: "forged" }, 400);
  await operator("", { ...request, action: "INVESTIGATE_HTTP_ERRORS" }, 400);
  await operator("", { ...request, planId: [plan.id] }, 400);
  await viewer("/invalid", undefined, 400);
  await viewer("/" + "a".repeat(64), undefined, 404);
  assert.equal(mock.calls.length, 0);

  const result = await operator("", request);
  assert.deepEqual(result, { id: result.id, state: "REQUESTED" });
  assert.deepEqual(await operator("", request), result);
  const path = "/" + result.id;
  const detail = await viewer(path);
  assert.equal(detail.requestedBy, "alice");
  assert.equal(detail.incidentId, snapshot.incidentId);
  assert.equal(detail.rootCauseAnalysisId, plan.rootCauseAnalysisId);
  assert.equal(detail.planInputHash, plan.inputHash);
  assert.deepEqual(detail.policy, EXECUTION_POLICY);
  assert.equal(detail.faultRevision, mock.controls.observe(mock.active).revision);
  assert.equal(detail.simulatorInstance, mock.controls.instanceId);
  assert.equal(detail.risk, "MODERATE");
  assert.deepEqual(detail.limitations, []);
  assert.deepEqual(new Set(detail.evidence.map(ref => ref.source)), new Set(["metrics", "logs"]));
  assert.equal(detail.events.length, 1);
  assert.equal(detail.events[0].operator, "alice");
  assert.equal(detail.events[0].details, undefined);
  const pending = review(detail);
  await viewer(path + "/approve", pending, 403);
  await operator(path + "/approve", pending, 403);
  await operator(path + "/reject", pending, 403);
  await operator(path + "/execute", { ...pending, confirm: true }, 409);
  await approver(path + "/approve", { ...pending, action: latencyAction }, 400);
  await approver(path + "/approve", { ...pending, version: "0" }, 400);
  await approver(path + "/approve", { ...pending, approvalDigest: "f".repeat(64) }, 409);
  assert.equal((await approver(path + "/approve", pending)).state, "APPROVED");
  await approver(path + "/reject", pending, 409);
  await approver(path + "/approve", pending, 409);
  const approved = await viewer(path);
  assert.equal(approved.approvedBy, "bob");
  const confirm = { ...review(approved), confirm: true };
  await approver(path + "/execute", confirm, 403);
  await viewer(path + "/execute", confirm, 403);
  await operator(path + "/execute", review(approved), 400);
  await operator(path + "/execute", { ...confirm, confirm: false }, 400);
  await operator(path + "/execute", { ...confirm, approvalDigest: "f".repeat(64) }, 409);
  assert.equal(posts(mock), 0);

  mock.failures.readback = true;
  assert.equal((await operator(path + "/execute", confirm)).state, "UNCERTAIN");
  await operator(path + "/execute", confirm, 409);
  const uncertain = await viewer(path);
  assert.equal(uncertain.application, "ACKNOWLEDGED");
  assert.equal(uncertain.code, "SIMULATOR_UNAVAILABLE");
  assert.equal(uncertain.recovery.status, "UNVERIFIED");
  assert.doesNotMatch(JSON.stringify(uncertain), /receipt|preAction|lastExecutionId|forged|authorization/i);
  await approver(path + "/reconcile", review(uncertain), 403);
  mock.failures.readback = false;
  assert.equal((await operator(path + "/reconcile", review(uncertain))).state, "APPLIED");
  const applied = await viewer(path);
  assert.equal(applied.recovery.status, "PENDING_WINDOW");
  mock.fixture.now += 90_000;
  await operator(path + "/reconcile", review(applied));
  const recovered = await viewer(path);
  assert.equal(recovered.recovery.status, "SYMPTOM_BELOW_THRESHOLD");
  assert.equal(recovered.recovery.requests, mock.fixture.traffic);
  assert.deepEqual(recovered.events.map(event => event.type),
    ["REQUESTED", "APPROVED", "EXECUTING", "UNCERTAIN", "RECONCILED", "RECONCILED"]);
  assert.deepEqual(recovered.events.map(event => event.operator), ["alice", "bob", "alice", "alice", "alice", "alice"]);
  assert.equal(posts(mock), 1);
});

test("dashboard denies self approval and honors rejection, revision conflicts and expiry", async t => {
  const { plan, action, now } = await seed("latency");
  const mock = simulatorMock(now, action);
  const { operator, approver } = await dashboard(t, mock);
  // A CLI request or a role change can leave an approver as the requester.
  const self = await remediationExecutions(prisma, mock.client, mock.clock).request(plan.id, action, "bob");
  const path = "/" + self.id;
  assert.equal((await approver(path + "/approve", review(self), 403)).code, "SELF_APPROVAL");
  assert.equal((await approver(path + "/reject", review(self))).state, "REJECTED");
  await operator(path + "/execute", { ...review(await operator(path)), confirm: true }, 409);
  for (const failure of ["revision", "blocked", "expired"]) {
    mock.fixture.now = now - 65_000;
    mock.controls.set(mock.active, true, 1500);
    mock.fixture.now = now;
    const input = await seed("latency");
    const created = await operator("", { planId: input.plan.id, action });
    const route = "/" + created.id;
    const detail = await approver(route);
    if (failure === "blocked") {
      await approver(route + "/approve", review(detail));
      const confirm = { ...review(await operator(route)), confirm: true };
      mock.client.enabled = false;
      assert.equal((await operator(route + "/execute", confirm, 403)).code, "EXECUTION_DISABLED");
      mock.client.enabled = true;
      mock.controls.set(mock.active, true, 1501);
      assert.equal((await operator(route + "/execute", confirm)).state, "BLOCKED");
      assert.equal((await operator(route)).code, "FAULT_REVISION_CONFLICT");
    } else if (failure === "revision") {
      mock.controls.set(mock.active, true, 1700);
      const stale = await approver(route + "/approve", review(detail), 409);
      assert.equal(stale.code, "FAULT_REVISION_CONFLICT");
    } else {
      mock.fixture.now = Date.parse(detail.expiresAt);
      assert.equal((await approver(route)).approvalExpired, true);
      assert.equal((await approver(route + "/approve", review(detail))).state, "EXPIRED");
    }
  }
  assert.equal(posts(mock), 0);
});

test("never releases an uncertain target when a later write erased the receipt", async () => {
  const input = await seed();
  const mock = simulatorMock(input.now);
  const { executor, row } = await approved(input, mock);
  mock.failures.readback = true;
  assert.equal((await executor.execute(row.id, "executor")).state, "UNCERTAIN");
  mock.failures.readback = false;
  mock.fixture.now += 90_000;
  mock.controls.set("error", true);
  const unresolved = await executor.reconcile(row.id, "observer");
  assert.equal(unresolved.state, "UNCERTAIN");
  assert.equal(unresolved.outcome.faultVerification, "RECEIPT_NOT_OBSERVED");
  assert.equal((await executor.execute(row.id, "observer")).state, "UNCERTAIN");
  assert.equal(posts(mock), 1);
});
