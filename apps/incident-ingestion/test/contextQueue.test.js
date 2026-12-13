import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
const {
  claimPendingOutboxRecords,
  dispatchOutboxRecord,
  runOutboxDispatcher,
} = await import("../src/workers/contextDispatcher.js");
const { contextCollectionJobId } = await import("../src/queue/contextQueue.js");
const { processContextCollectionJob } = await import("../src/workers/contextJobProcessor.js");

function outboxRecord() {
  return {
    id: randomUUID(),
    incidentId: randomUUID(),
    collectionId: randomUUID(),
    claimToken: randomUUID(),
  };
}

function mockPrisma(record) {
  const state = { status: "PENDING", claimToken: record.claimToken, lastError: null };
  return {
    state,
    outbox: {
      async updateMany({ where, data }) {
        if (where.id !== record.id || where.claimToken !== state.claimToken) return { count: 0 };
        Object.assign(state, structuredClone(data));
        if (data.status) state.status = data.status;
        return { count: 1 };
      },
    },
  };
}

test("failed Redis enqueue leaves the Outbox record pending for retry", async () => {
  const record = outboxRecord();
  const prismaClient = mockPrisma(record);
  const errors = [];

  const result = await dispatchOutboxRecord({
    record,
    prismaClient,
    queue: { add: async () => { throw Object.assign(new Error("Redis unavailable"), { code: "ECONNREFUSED" }); } },
    logger: { error: (...args) => errors.push(args) },
  });

  assert.equal(result, false);
  assert.equal(prismaClient.state.status, "PENDING");
  assert.equal(prismaClient.state.claimToken, null);
  assert.equal(prismaClient.state.leaseExpiresAt, null);
  assert.match(prismaClient.state.lastError, /Redis unavailable/);
  assert.equal(errors.length, 1);
});

test("successful enqueue marks the Outbox record dispatched", async () => {
  const record = outboxRecord();
  const prismaClient = mockPrisma(record);

  const result = await dispatchOutboxRecord({
    record,
    prismaClient,
    queue: { add: async () => ({ id: contextCollectionJobId(record.collectionId) }) },
  });

  assert.equal(result, true);
  assert.equal(prismaClient.state.status, "DISPATCHED");
  assert.ok(prismaClient.state.dispatchedAt instanceof Date);
  assert.equal(prismaClient.state.claimToken, null);
});

test("re-dispatching a collection uses the same deterministic BullMQ job ID", async () => {
  const record = outboxRecord();
  const jobs = new Map();
  const queue = {
    async add(_name, _data, options) {
      if (!jobs.has(options.jobId)) jobs.set(options.jobId, { id: options.jobId });
      return jobs.get(options.jobId);
    },
  };

  await dispatchOutboxRecord({ record, prismaClient: mockPrisma(record), queue });
  await dispatchOutboxRecord({ record, prismaClient: mockPrisma(record), queue });

  assert.equal(contextCollectionJobId(record.collectionId), `context-${record.collectionId}`);
  assert.equal(jobs.size, 1);
  assert.deepEqual([...jobs.keys()], [contextCollectionJobId(record.collectionId)]);
});

test("worker accepts a valid context job for an existing incident", async () => {
  const incidentId = randomUUID();
  const collectionId = randomUUID();
  const logEntries = [];

  const result = await processContextCollectionJob({
    id: contextCollectionJobId(collectionId),
    data: { incidentId, collectionId },
  }, {
    prismaClient: {
      incident: { findUnique: async () => ({
        id: incidentId,
        service: "payment-service",
        startedAt: new Date("2026-12-13T11:00:00Z"),
        status: "FIRING",
        resolvedAt: null,
        alerts: [],
      }) },
      $transaction: async (callback) => {
        let record;
        return callback({ incidentContext: {
          createMany: async ({ data }) => { record ??= structuredClone(data[0]); return { count: 1 }; },
          findUnique: async () => structuredClone(record),
          update: async ({ data }) => Object.assign(record, structuredClone(data)),
        } });
      },
    },
    capturedAt: new Date("2026-12-13T12:00:00Z"),
    collectMetrics: async () => ({
      status: "SUCCESS",
      partial: false,
      data: {
        source: "prometheus",
        window: { start: "2026-12-13T10:55:00.000Z", end: "2026-12-13T12:00:00.000Z" },
        stepSeconds: 15,
        queries: [],
      },
      error: null,
    }),
    logger: { info: (...args) => logEntries.push(args) },
  });

  assert.deepEqual(result, { incidentId, collectionId, accepted: true, status: "PARTIAL" });
  assert.equal(logEntries.length, 1);
});

test("dispatcher logs the failed Outbox operation and nested Prisma/driver timeout details safely", async () => {
  const socketTimeout = Object.assign(new Error("connect timed out: postgres://user:secret@neon.example/db"), {
      code: "ETIMEDOUT",
      syscall: "connect",
      address: "203.0.113.10",
      port: 5432,
  });
  const timeout = Object.assign(new AggregateError([socketTimeout]), {
    name: "PrismaClientUnknownRequestError",
    code: "ETIMEDOUT",
    meta: { modelName: "Outbox", password: "do-not-log" },
  });
  const prismaClient = {
    $transaction: (callback) => callback({
      $queryRaw: async () => { throw timeout; },
    }),
  };

  await assert.rejects(
    claimPendingOutboxRecords({ prismaClient }),
    (error) => error.dispatcherOperation === "outbox.select-pending-skip-locked"
  );

  const logged = [];
  const controller = new AbortController();
  await runOutboxDispatcher({
    signal: controller.signal,
    dispatchBatch: async () => { throw timeout; },
    logger: { error: (...args) => { logged.push(args); controller.abort(); } },
  });

  assert.equal(logged.length, 1);
  assert.equal(logged[0][0], "Outbox dispatcher iteration failed");
  assert.equal(logged[0][1].operation, "outbox.select-pending-skip-locked");
  assert.equal(logged[0][1].error.name, "PrismaClientUnknownRequestError");
  assert.equal(logged[0][1].error.code, "ETIMEDOUT");
  assert.equal(logged[0][1].error.meta.modelName, "Outbox");
  assert.equal(logged[0][1].error.meta.password, "[redacted]");
  assert.equal(logged[0][1].error.errors[0].code, "ETIMEDOUT");
  assert.equal(logged[0][1].error.errors[0].address, "203.0.113.10");
  const aggregateErrors = JSON.parse(logged[0][1].aggregateErrors);
  assert.deepEqual(aggregateErrors[0], {
    path: "error.errors[0]",
    name: "Error",
    code: "ETIMEDOUT",
    address: "203.0.113.10",
    family: "IPv4",
    port: 5432,
    syscall: "connect",
    message: "connect timed out: [redacted-url]",
  });
  assert.doesNotMatch(JSON.stringify(logged), /secret|do-not-log/);
});
