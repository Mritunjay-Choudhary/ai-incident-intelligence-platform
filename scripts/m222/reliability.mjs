import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, test } from "node:test";
import { verifyRecoveryUpgrade } from "./migration.mjs";

const exec = promisify(execFile);
const app = fileURLToPath(new URL("../../apps/incident-ingestion/", import.meta.url));
const composeFile = fileURLToPath(new URL("./compose.yml", import.meta.url));
const project = `m222-${randomUUID().slice(0, 8)}`;
const compose = (...args) => exec("docker", ["compose", "-p", project, "-f", composeFile, ...args], {
  env: { ...process.env, COMPOSE_DISABLE_ENV_FILE: "true" },
});
const verifyContainerSignal = process.argv.includes("--container-signal");
const logger = { info() {}, warn() {}, error() {} };
const children = new Set();
const due = new Date(0);
let prisma, disconnectDatabase, connection, queue, telemetry, healthUrl, historical, databaseUrl;
let delivery, dispatchModule, pipeline, persistAlertmanagerPayload, contextCollectionJobId;
let telemetryGate;

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function port() {
  const server = createServer();
  const selected = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return selected;
}

async function eventually(check, message, timeout = 30_000) {
  const stopAt = Date.now() + timeout;
  do {
    if (await check()) return;
    await wait(200);
  } while (Date.now() < stopAt);
  assert.fail(message);
}

function child(mode) {
  const worker = fork(new URL("./worker.mjs", import.meta.url), [mode], {
    cwd: app, stdio: ["ignore", "pipe", "pipe", "ipc"], execArgv: [],
  });
  children.add(worker);
  let output = "";
  for (const stream of [worker.stdout, worker.stderr]) {
    stream.on("data", (chunk) => { output = (output + chunk).slice(-5000); });
  }
  const exited = once(worker, "exit").then(([code, signal]) => {
    children.delete(worker);
    return { code, signal, output };
  });
  return { worker, exited };
}

async function reach({ worker, exited }, expected) {
  const controller = new AbortController();
  try {
    const [message] = await Promise.race([
      once(worker, "message", { signal: controller.signal }),
      exited.then(({ output }) => { throw new Error(`Worker exited before ${expected}\n${output}`); }),
      wait(30_000, undefined, { signal: controller.signal }).then(() => assert.fail(`Worker did not reach ${expected}`)),
    ]);
    assert.equal(message, expected);
  } finally {
    controller.abort();
  }
}

async function kill({ worker, exited }) {
  worker.kill("SIGKILL");
  await exited;
}

before(async () => {
  const pgPort = await port();
  const redisPort = await port();
  process.env.M222_PG_PORT = String(pgPort);
  process.env.M222_REDIS_PORT = String(redisPort);
  await compose("up", "-d", "--wait", "postgres", "redis");
  assert.equal((await compose("port", "postgres", "5432")).stdout.trim(), `127.0.0.1:${pgPort}`);
  assert.equal((await compose("port", "redis", "6379")).stdout.trim(), `127.0.0.1:${redisPort}`);
  databaseUrl = `postgresql://postgres:m222-disposable@127.0.0.1:${pgPort}/m222_reliability`;
  telemetry = createServer(async (request, response) => {
    if (telemetryGate) {
      telemetryGate.entered.resolve();
      await telemetryGate.release.promise;
    }
    const data = request.url.startsWith("/api/v1/query_range") ? { resultType: "matrix", result: [] }
      : request.url.startsWith("/loki/") ? { resultType: "streams", result: [] } : [];
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "success", data }));
  });
  const telemetryUrl = `http://127.0.0.1:${await listen(telemetry)}`;
  const healthPort = await port();
  healthUrl = `http://127.0.0.1:${healthPort}`;
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    DOTENV_CONFIG_PATH: fileURLToPath(new URL("./no-dotenv", import.meta.url)),
    AUTO_RCA_ENABLED: "false", REMEDIATION_EXECUTION_ENABLED: "false", DATABASE_POOL_MAX: "6",
    PROMETHEUS_URL: telemetryUrl, LOKI_URL: telemetryUrl, JAEGER_URL: telemetryUrl,
    WORKER_HEALTH_HOST: "127.0.0.1", WORKER_HEALTH_PORT: String(healthPort),
    OUTBOX_IDLE_MAX_MS: "2000", CONTEXT_RECONCILE_IDLE_MAX_MS: "5000", PIPELINE_IDLE_MAX_MS: "2000",
  });
  await exec(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], { cwd: app });
  await exec(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "diff",
    "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--exit-code"], { cwd: app });
  ({ prisma, disconnectDatabase } = await import("../../apps/incident-ingestion/src/config/database.js"));
  dispatchModule = await import("../../apps/incident-ingestion/src/workers/contextDispatcher.js");
  delivery = await import("../../apps/incident-ingestion/src/workers/contextFinalization.js");
  pipeline = await import("../../apps/incident-ingestion/src/workers/pipelineStages.js");
  const transport = await import("../../apps/incident-ingestion/src/queue/contextQueue.js");
  ({ contextCollectionJobId } = transport);
  ({ queue, connection } = transport.createContextQueue());
  queue.on("error", () => {});
  connection.on("error", () => {});
  await queue.waitUntilReady();
  ({ persistAlertmanagerPayload } = await import("../../apps/incident-ingestion/src/services/alertPersistence.js"));
  assert.deepEqual(await prisma.$queryRaw`SELECT current_database() AS db`, [{ db: "m222_reliability" }]);
  const { rcaSnapshot } = await import("../../apps/incident-ingestion/fixtures/rca.js");
  const { processCollection } = await import("../../apps/incident-ingestion/src/analysis/persistence.js");
  const { incident, ...saved } = rcaSnapshot("http-errors");
  const old = await prisma.incident.create({ data: { ...incident, id: randomUUID(), title: "Historical fixture" } });
  const previous = await prisma.incidentContext.create({ data: { ...saved, incidentId: old.id, collectionId: randomUUID() } });
  historical = { previous, analysis: await processCollection(prisma, previous.collectionId) };
});

after(async () => {
  for (const worker of children) worker.kill("SIGKILL");
  await queue?.close();
  connection?.disconnect();
  await disconnectDatabase?.();
  telemetry?.close();
  if (process.env.M222_PG_PORT && process.env.M222_REDIS_PORT) {
    await compose("--profile", "worker-signal", "down", "--timeout", "5");
    console.log(`Disposable PostgreSQL volume retained as ${project}_postgres-data`);
  }
});

async function seed() {
  const groupKey = randomUUID();
  const labels = { alertname: "HighPaymentServiceErrorRate", service: "payment-service", severity: "warning" };
  await persistAlertmanagerPayload({
    groupKey, truncatedAlerts: 0, groupLabels: labels, commonLabels: labels, commonAnnotations: {},
    alerts: [{ fingerprint: randomUUID(), status: "firing", startsAt: new Date(Date.now() - 15_000).toISOString(),
      endsAt: "0001-01-01T00:00:00Z", labels, annotations: {} }],
  }, prisma);
  const incident = await prisma.incident.findUniqueOrThrow({ where: { groupKey } });
  return { incidentId: incident.id, collectionId: incident.initialContextCollectionId };
}

const outbox = ({ collectionId }) => prisma.outbox.findUniqueOrThrow({ where: { collectionId } });
const snapshot = ({ collectionId }) => prisma.incidentContext.findUniqueOrThrow({ where: { collectionId } });
const job = ({ collectionId }) => queue.getJob(contextCollectionJobId(collectionId));
const dispatch = (options = {}) => dispatchModule.dispatchPendingOutboxBatch({ prismaClient: prisma, queue, logger, ...options });
const reconcile = (record) => delivery.reconcileContextDelivery(prisma, queue, record);
const stages = ({ collectionId }) => prisma.incidentPipelineStage.findMany({ where: { collectionId } });
const stage = (record, kind) => stages(record).then((rows) => rows.find((row) => row.kind === kind));
const patchOutbox = ({ collectionId }, data) => prisma.outbox.update({ where: { collectionId }, data });
const patchStage = ({ id }, data) => prisma.incidentPipelineStage.update({ where: { id }, data });

async function restartRedis() {
  await compose("stop", "redis");
  await eventually(() => connection.status !== "ready", "Redis client did not observe interruption");
  await compose("up", "-d", "--wait", "redis");
  await eventually(() => connection.status === "ready", "Redis client did not reconnect");
}

async function finalize(record, mode = "success") {
  const consumer = child(mode);
  try {
    await Promise.race([
      eventually(async () => (await outbox(record)).collectionFinalizedAt, "Collection did not finalize", 65_000),
      consumer.exited.then(({ output }) => { throw new Error(`Consumer exited before finalization\n${output}`); }),
    ]);
  } finally {
    await kill(consumer);
  }
}

async function advance(record, kind, policy = pipeline.pipelineConfiguration({}), providerFactory) {
  let claimed;
  // A committed stage can still precede its millisecond availability timestamp.
  await eventually(async () => {
    claimed = await pipeline.claimPipelineStage(prisma);
    return claimed;
  }, `Expected an available ${kind} stage`, 5_000);
  assert.equal(claimed.collectionId, record.collectionId);
  assert.equal(claimed.kind, kind);
  await pipeline.processPipelineStage(prisma, claimed, { policy, providerFactory });
  return stage(record, kind);
}

test("pending recovery migration preserves existing incidents, context, outbox, and stage data", async () => {
  await verifyRecoveryUpgrade({ exec, app, db: databaseUrl });
});

test("Redis outage before publication, lost acknowledgement, and concurrent repair after queue loss", async () => {
  const record = await seed();
  await compose("stop", "redis");
  await eventually(() => connection.status !== "ready", "Redis did not stop");
  await dispatch();
  assert.equal((await outbox(record)).status, "PENDING");
  await compose("up", "-d", "--wait", "redis");
  await eventually(() => connection.status === "ready", "Redis did not restart");
  await patchOutbox(record, { leaseExpiresAt: due });
  await dispatch({
    queue: { add: async (...args) => { await queue.add(...args); throw new Error("Injected lost publication acknowledgement"); } },
  });
  assert.equal((await outbox(record)).status, "PENDING");
  assert.equal(await (await job(record)).getState(), "waiting");
  await patchOutbox(record, { leaseExpiresAt: due });
  assert.equal((await dispatch()).dispatched, 1);
  await reconcile(record);
  assert.equal((await outbox(record)).collectionRepairAttempts, 0);
  await restartRedis();
  assert.equal(await job(record), undefined);
  await patchOutbox(record, { leaseExpiresAt: due });
  await Promise.all(Array.from({ length: 6 }, () => reconcile(record)));
  assert.equal((await outbox(record)).collectionRepairAttempts, 1);
  assert.equal(await (await job(record)).getState(), "waiting");
  await finalize(record);
  assert.equal((await advance(record, "ANALYSIS")).state, "COMPLETED");
  const saved = await snapshot(record);
  await restartRedis();
  await reconcile(record);
  assert.equal(await job(record), undefined);
  assert.deepEqual(await snapshot(record), saved);

  const exhausted = await seed();
  await dispatch();
  await restartRedis();
  await patchOutbox(exhausted, { collectionRepairAttempts: delivery.CONTEXT_REPAIR_ATTEMPTS });
  await reconcile(exhausted);
  assert.equal((await outbox(exhausted)).collectionFailureCode, "context_delivery_exhausted");
  assert.ok((await outbox(exhausted)).collectionFinalizedAt);
  await reconcile(exhausted);
  assert.equal(await job(exhausted), undefined);
});

test("process killed before and after commit preserves the collection window and finalized results", async () => {
  const record = await seed();
  await dispatch();
  const beforeCommit = child("before_commit");
  await reach(beforeCommit, "ready_to_commit");
  const before = await snapshot(record);
  assert.equal((await outbox(record)).collectionFinalizedAt, null);
  assert.deepEqual(await stages(record), []);
  await kill(beforeCommit);
  assert.equal(await (await job(record)).getState(), "active");
  await restartRedis();
  await patchOutbox(record, { collectionLeaseExpiresAt: due, leaseExpiresAt: due });
  await reconcile(record);
  const afterCommit = child("after_commit");
  await reach(afterCommit, "committed");
  const after = await snapshot(record);
  assert.ok(after.finalizedAt);
  assert.equal(after.windowStart.getTime(), before.windowStart.getTime());
  assert.equal(after.windowEnd.getTime(), before.windowEnd.getTime());
  await kill(afterCommit);
  await restartRedis();
  await reconcile(record);
  assert.equal(await job(record), undefined);
  assert.deepEqual(await snapshot(record), after);
  assert.equal((await stages(record)).length, 1);
  assert.equal((await advance(record, "ANALYSIS")).state, "COMPLETED");
});

test("PostgreSQL interruption, abandoned claims, and stale stage fencing", async () => {
  const record = await seed();
  await dispatch();
  const interrupted = child("before_commit");
  await reach(interrupted, "ready_to_commit");
  await compose("stop", "postgres");
  await assert.rejects(() => prisma.$queryRaw`SELECT 1`);
  await kill(interrupted);
  await compose("up", "-d", "--wait", "postgres");
  assert.equal((await outbox(record)).collectionFinalizedAt, null);
  await restartRedis();
  await patchOutbox(record, { collectionLeaseExpiresAt: due, leaseExpiresAt: due });
  await reconcile(record);
  await finalize(record);
  const abandoned = child("stage_claim");
  await reach(abandoned, "stage_claimed");
  const stale = await stage(record, "ANALYSIS");
  await kill(abandoned);
  await patchStage(stale, { availableAt: due });
  const contenders = await Promise.all(Array.from({ length: 5 }, () => pipeline.claimPipelineStage(prisma)));
  const [owned] = contenders.filter(Boolean);
  assert.equal(contenders.filter(Boolean).length, 1);
  assert.notEqual(stale.claimToken, owned.claimToken);
  await pipeline.processPipelineStage(prisma, stale, { policy: pipeline.pipelineConfiguration({}) });
  assert.equal(await prisma.incidentEvidenceAnalysis.count({ where: { collectionId: record.collectionId } }), 0);
  await pipeline.processPipelineStage(prisma, owned, { policy: pipeline.pipelineConfiguration({}) });
  assert.equal(await prisma.incidentEvidenceAnalysis.count({ where: { collectionId: record.collectionId } }), 1);
});

test("Redis loss cannot reset processing attempts and permanent failures do not retry", async () => {
  const record = await seed();
  await dispatch();
  const consumer = child("partial");
  await eventually(async () => {
    const row = await outbox(record);
    return row.collectionAttempts > 0 && await (await job(record))?.getState() === "delayed";
  }, "Expected first partial collection and delayed retry");
  await kill(consumer);
  const previous = await snapshot(record);
  assert.equal(previous.metricsStatus, "EMPTY");
  await reconcile(record);
  assert.equal((await outbox(record)).collectionRepairAttempts, 0);
  await restartRedis();
  await patchOutbox(record, { leaseExpiresAt: due });
  await reconcile(record);
  await finalize(record, "retry");
  assert.equal((await outbox(record)).collectionAttempts, 5);
  const saved = await snapshot(record);
  assert.equal(saved.windowStart.getTime(), previous.windowStart.getTime());
  assert.equal(saved.windowEnd.getTime(), previous.windowEnd.getTime());
  assert.equal(saved.metricsStatus, previous.metricsStatus);
  assert.equal(saved.logsError.code, "http_503");
  await advance(record, "ANALYSIS");

  const permanent = await seed();
  await dispatch();
  await finalize(permanent, "permanent");
  assert.equal((await outbox(permanent)).collectionAttempts, 1);
  assert.equal((await snapshot(permanent)).logsError.code, "http_400");
  await advance(permanent, "ANALYSIS");
});

test("dispatch exhaustion persists until a guarded one-time recovery", async () => {
  const record = await seed();
  await patchOutbox(record, { attemptCount: dispatchModule.OUTBOX_DISPATCH_ATTEMPTS });
  await dispatch();
  const exhausted = await outbox(record);
  assert.equal(exhausted.collectionFailureCode, "context_dispatch_exhausted");
  assert.equal(await job(record), undefined);
  const invokeRecovery = (expectedAttemptCount) =>
    delivery.recoverCollectionDispatch(prisma, queue, { collectionId: record.collectionId, expectedAttemptCount });
  assert.equal(await invokeRecovery(exhausted.attemptCount - 1), false);
  const command = exec(process.execPath, ["src/workers/recover.js", "collection", record.collectionId, String(exhausted.attemptCount)],
    { cwd: app, timeout: 15_000 }).then(({ stdout }) => {
    assert.match(stdout, /Recovery scheduled/);
    return true;
  }, ({ code, stdout }) => {
    assert.equal(code, 1);
    assert.match(stdout, /Recovery guard did not match/);
    return false;
  });
  const recoveries = await Promise.all([command, invokeRecovery(exhausted.attemptCount)]);
  assert.equal(recoveries.filter(Boolean).length, 1);
  await dispatch();
  assert.equal((await outbox(record)).attemptCount, exhausted.attemptCount + 1);
  await finalize(record);
  assert.equal(await invokeRecovery(exhausted.attemptCount), false);
  await advance(record, "ANALYSIS");
});

test("durable RCA quota and a killed provider caller never create a replay or execution request", async () => {
  const record = await seed();
  await dispatch();
  await finalize(record);
  const policy = {
    ...pipeline.pipelineConfiguration({}), enabled: true, provider: "mock", dailyRequestLimit: 1,
    settings: { model: "native-fixture", maxAttempts: 1 },
  };
  await advance(record, "ANALYSIS", policy);
  const [{ day }] = await prisma.$queryRaw`SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date AS day`;
  await prisma.rcaRequestBudget.create({ data: { day, used: 1 } });
  const { mockProvider } = await import("../../apps/incident-ingestion/src/rca/contracts.js");
  let replayed = 0;
  const rejectDispatch = () => mockProvider(() => { replayed += 1; throw new Error("Unexpected provider call"); });
  const deferred = await advance(record, "RCA", policy, rejectDispatch);
  assert.equal(deferred.state, "QUOTA_DEFERRED");
  await prisma.rcaRequestBudget.update({ where: { day }, data: { used: 0 } });
  await patchStage(deferred, { availableAt: due });
  const interrupted = child("provider_in_flight");
  await reach(interrupted, "provider_sent");
  await kill(interrupted);
  const rca = await prisma.incidentRootCauseAnalysis.findFirstOrThrow({
    where: { evidenceAnalysis: { collectionId: record.collectionId } },
  });
  assert.equal(rca.state, "IN_FLIGHT");
  await prisma.incidentRootCauseAnalysis.update({ where: { id: rca.id }, data: { leaseExpiresAt: due } });
  await patchStage(deferred, { availableAt: due });
  assert.equal((await advance(record, "RCA", policy, rejectDispatch)).state, "UNCERTAIN");
  assert.equal(await stage(record, "RECOMMENDATION"), undefined);
  assert.equal((await prisma.rcaRequestBudget.findUniqueOrThrow({ where: { day } })).used, 1);
  assert.equal(replayed, 0);
  assert.equal(await prisma.incidentRemediationExecution.count(), 0);
});

test("real worker health, graceful drain, restart, and historical evidence preservation", async () => {
  const service = child("graceful_signal");
  const ready = async () => (await fetch(`${healthUrl}/health`).catch(() => null))?.ok;
  await eventually(ready, "Worker readiness did not recover");
  const response = await fetch(`${healthUrl}/metrics`);
  assert.match(await response.text(), /incident_worker_ready 1/);
  const hold = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  telemetryGate = hold;
  let record;
  try {
    record = await seed();
    await eventually(async () => (await outbox(record)).collectionClaimToken, "Worker did not claim the collection");
    await Promise.race([hold.entered.promise, wait(5000, undefined, { ref: false }).then(() => assert.fail("No collector request"))]);
    if (process.platform === "win32") service.worker.send("drain");
    else service.worker.kill("SIGTERM");
    await eventually(async () => !await ready(), "Worker still reported readiness after receiving the drain signal");
  } finally {
    telemetryGate = undefined;
    hold.release.resolve();
  }
  const shutdown = await service.exited;
  assert.equal(shutdown.code, 0, shutdown.output);
  assert.match(shutdown.output, /Context worker drained/);
  assert.ok((await outbox(record)).collectionFinalizedAt);
  const restart = child("production");
  try {
    await eventually(ready, "Restarted worker did not become ready");
    await eventually(async () => (await stage(record, "ANALYSIS"))?.state === "COMPLETED", "Restarted worker did not resume the drained collection");
    const pending = await seed();
    await eventually(async () => (await stage(pending, "ANALYSIS"))?.state === "COMPLETED", "Restarted worker did not finish pending work");
    assert.deepEqual(await snapshot(historical.previous), historical.previous);
    assert.deepEqual(await prisma.incidentEvidenceAnalysis.findUnique({ where: { id: historical.analysis.id } }), historical.analysis);
    assert.equal(await prisma.incidentRemediationExecution.count(), 0);
  } finally {
    await kill(restart);
  }
});

test("Linux container receives and drains on native SIGTERM", { skip: !verifyContainerSignal }, async () => {
  await compose("--profile", "worker-signal", "up", "-d", "--wait", "worker");
  await compose("--profile", "worker-signal", "stop", "worker");
  const { stdout, stderr } = await compose("--profile", "worker-signal", "logs", "--no-color", "worker");
  assert.match(stdout + stderr, /SIGTERM received; closing context worker/);
  assert.match(stdout + stderr, /Context worker drained/);
  const { stdout: status } = await compose("--profile", "worker-signal", "ps", "--all", "--format", "json", "worker");
  assert.equal(JSON.parse(status.trim()).ExitCode, 0);
});
