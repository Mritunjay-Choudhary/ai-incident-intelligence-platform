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
import { processCollection } from "../src/analysis/persistence.js";
import { mockProvider, ProviderError } from "../src/rca/contracts.js";
import { runRca } from "../src/rca/execute.js";
import { rcaSnapshot } from "../fixtures/rca.js";

const migrationRoot = new URL("../prisma/migrations/", import.meta.url);
const settings = { model: "fixture", maxAttempts: 2 };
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
  const directories = await readdir(migrationRoot, { withFileTypes: true });
  for (const entry of directories.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    await db.exec(await readFile(new URL(entry.name + "/migration.sql", migrationRoot), "utf8"));
  }
  await db.exec("CREATE TABLE test_rca_terminal (hash text PRIMARY KEY, state text NOT NULL)");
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

async function analysisId() {
  const { incident, ...snapshot } = rcaSnapshot("http-errors");
  const incidentId = randomUUID();
  const collectionId = randomUUID();
  await prisma.incident.create({ data: { ...incident, id: incidentId, title: "Synthetic automatic RCA test" } });
  await prisma.incidentContext.create({ data: { ...snapshot, incidentId, collectionId } });
  return (await processCollection(prisma, collectionId)).id;
}

async function recordTerminal(tx, row) {
  await tx.$executeRaw`
    INSERT INTO test_rca_terminal (hash, state) VALUES (${row.requestHash}, ${row.state}) ON CONFLICT DO NOTHING
  `;
}

const automation = { dailyRequestLimit: 100, concurrency: 1, onTerminal: recordTerminal };

function run(id, provider, overrides = {}, client = prisma) {
  return runRca(client, id, provider, settings, Date.now, { ...automation, ...overrides });
}

test("automatic RCA bounds concurrency, coalesces duplicates and charges the maximum attempts once", async () => {
  const [id, other] = await Promise.all([analysisId(), analysisId()]);
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  let calls = 0;
  const provider = mockProvider(() => {
    calls++;
    entered.resolve();
    return response.promise;
  });
  const first = run(id, provider);
  try {
    await Promise.race([entered.promise, first]);
    assert.equal((await run(id, provider)).state, "IN_FLIGHT");
    const deferred = await run(other, provider);
    assert.equal(deferred.state, "QUOTA_DEFERRED");
    assert.equal(deferred.failureCode, "capacity");
    assert.ok(deferred.retryAt > new Date());
    assert.equal(calls, 1);
  } finally {
    response.resolve(validResponse);
  }
  const completed = await first;
  assert.equal(completed.state, "COMPLETED");
  assert.equal(completed.automatic, true);
  const records = await prisma.$queryRaw`SELECT state FROM test_rca_terminal WHERE hash = ${completed.requestHash}`;
  assert.deepEqual(records, [{ state: "COMPLETED" }]);
  assert.equal((await run(id, provider)).id, completed.id);
  const { _sum } = await prisma.rcaRequestBudget.aggregate({ _sum: { used: true } });
  assert.equal(_sum.used, settings.maxAttempts);
  assert.equal(calls, 1);
});

test("persistent quota deferrals preserve the reservation allowance and opt-out permits only reconciliation", async () => {
  const id = await analysisId();
  const unused = await analysisId();
  let calls = 0;
  const provider = mockProvider(() => { calls++; return validResponse; });
  for (let attempt = 0; attempt < 5; attempt++) {
    const deferred = await run(id, provider, { dailyRequestLimit: 1 });
    assert.equal(deferred.state, "QUOTA_DEFERRED");
    assert.equal(deferred.failureCode, "quota");
    assert.equal(deferred.retryAt.getUTCHours(), 0);
  }
  for (const evidenceId of [id, unused]) assert.equal((await run(evidenceId, provider, { allowDispatch: false })).state, "SKIPPED");
  assert.equal(await prisma.incidentRootCauseAnalysis.count({ where: { evidenceAnalysisId: unused } }), 0);
  assert.equal(calls, 0);
  const completed = await run(id, provider);
  assert.equal(completed.state, "COMPLETED");
  assert.equal(completed.reservations, 1);
  assert.equal((await run(id, provider, { allowDispatch: false })).id, completed.id);
  assert.equal(calls, 1);
});

test("RCA outcome and successor callback commit together even after a completion rollback", async () => {
  const id = await analysisId();
  let callbacks = 0;
  let calls = 0;
  const row = await run(id, mockProvider(() => { calls++; return validResponse; }), {
    async onTerminal(tx, value) {
      await recordTerminal(tx, value);
      if (++callbacks === 1) throw new Error("simulated completion transaction failure");
    },
  });
  assert.equal(row.state, "COMPLETED");
  assert.equal(callbacks, 2);
  assert.equal(calls, 1);
  const records = await prisma.$queryRaw`SELECT state FROM test_rca_terminal WHERE hash = ${row.requestHash}`;
  assert.deepEqual(records, [{ state: "COMPLETED" }]);
});

test("lost admission acknowledgement never dispatches or refunds an uncertain execution", async () => {
  const id = await analysisId();
  const before = await prisma.rcaRequestBudget.aggregate({ _sum: { used: true } });
  const interrupted = {
    incidentEvidenceAnalysis: prisma.incidentEvidenceAnalysis,
    incidentRootCauseAnalysis: prisma.incidentRootCauseAnalysis,
    $queryRaw: prisma.$queryRaw.bind(prisma),
    async $transaction(transaction, options) {
      await prisma.$transaction(transaction, options);
      throw new Error("simulated loss of dispatch acknowledgement");
    },
  };
  let calls = 0;
  const provider = mockProvider(() => { calls++; return validResponse; });
  await assert.rejects(run(id, provider, {}, interrupted), /acknowledgement/);
  const stored = await prisma.incidentRootCauseAnalysis.findFirstOrThrow({ where: { evidenceAnalysisId: id } });
  assert.equal(stored.state, "IN_FLIGHT");
  assert.equal((await run(id, provider, { allowDispatch: false })).state, "IN_FLIGHT");
  await prisma.incidentRootCauseAnalysis.update({ where: { id: stored.id }, data: { leaseExpiresAt: new Date(0) } });
  const uncertain = await run(id, provider, { allowDispatch: false });
  assert.equal(uncertain.state, "UNCERTAIN");
  assert.equal(uncertain.failureCode, "dispatch_expired");
  assert.equal((await run(id, provider)).id, uncertain.id);
  const { _sum } = await prisma.rcaRequestBudget.aggregate({ _sum: { used: true } });
  assert.equal(_sum.used, before._sum.used + settings.maxAttempts);
  assert.equal(calls, 0);
});

test("provider quota and ambiguous outcomes stay terminal across subsequent automatic requests", async () => {
  for (const [failureCode, state] of [["quota", "FAILED"], ["rate_limit", "FAILED"], ["network", "UNCERTAIN"]]) {
    const id = await analysisId();
    let calls = 0;
    const provider = mockProvider(() => {
      calls++;
      throw new ProviderError(failureCode, { attempts: 1, uncertain: state === "UNCERTAIN" });
    });
    const row = await run(id, provider);
    assert.equal(row.state, state);
    assert.equal(row.failureCode, failureCode);
    assert.equal((await run(id, provider)).id, row.id);
    assert.equal(calls, 1);
  }
});
