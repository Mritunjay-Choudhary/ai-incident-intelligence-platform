import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
const {
  claimPendingOutboxRecords,
  dispatchOutboxRecord,
  OUTBOX_DISPATCH_ATTEMPTS,
  runOutboxDispatcher,
} = await import("../src/workers/contextDispatcher.js");
const { contextCollectionJobId, enqueueContextCollection } = await import("../src/queue/contextQueue.js");
const { reconcileContextDelivery } = await import("../src/workers/contextFinalization.js");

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
    logger: { warn: (...args) => errors.push(args) },
  });

  assert.equal(result, false);
  assert.equal(prismaClient.state.status, "PENDING");
  assert.equal(prismaClient.state.claimToken, null);
  assert.ok(prismaClient.state.leaseExpiresAt instanceof Date);
  assert.equal(prismaClient.state.lastError, "context_queue_unavailable");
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

test("context jobs use bounded terminal retention and jittered backoff", async () => {
  const { incidentId, collectionId } = outboxRecord();
  await enqueueContextCollection({
    async add(name, data, options) {
      assert.equal(name, "collect-incident-context");
      assert.deepEqual(data, { incidentId, collectionId });
      assert.deepEqual(options, {
        jobId: contextCollectionJobId(collectionId),
        attempts: 5,
        backoff: { type: "exponential", delay: 2_000, jitter: 0.5 },
        removeOnComplete: { age: 86_400, count: 1_000 },
        removeOnFail: { age: 259_200, count: 2_000 },
      });
    },
  }, { incidentId, collectionId });
});

test("dispatcher publishes fixed operation and driver codes without raw errors", async () => {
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
  assert.equal(logged[0][1].code, "ETIMEDOUT");
  assert.doesNotMatch(JSON.stringify(logged), /secret|do-not-log/);
});

test("exhausted publication confirms an accepted job without enqueueing again", async () => {
  const record = { ...outboxRecord(), attemptCount: OUTBOX_DISPATCH_ATTEMPTS, probeOnly: true };
  const prismaClient = mockPrisma(record);
  const result = await dispatchOutboxRecord({
    record, prismaClient,
    queue: {
      async getJob(id) {
        assert.equal(id, contextCollectionJobId(record.collectionId));
        return { id };
      },
      async add() { assert.fail("A positive lookup should acknowledge the existing job"); },
    },
  });
  assert.equal(result, true);
  assert.equal(prismaClient.state.status, "DISPATCHED");
});

test("exhausted publication keeps waiting if Redis cannot confirm job absence", async () => {
  const record = { ...outboxRecord(), attemptCount: OUTBOX_DISPATCH_ATTEMPTS, probeOnly: true };
  const prismaClient = mockPrisma(record);
  await dispatchOutboxRecord({
    record, prismaClient, logger: { warn() {} },
    queue: { async getJob() { throw new Error("Connection lost"); } },
  });
  assert.equal(prismaClient.state.status, "PENDING");
  assert.equal(prismaClient.state.collectionFailureCode, undefined);
  assert.equal(prismaClient.state.lastError, "context_queue_unavailable");
});

test("reconciliation leaves active, delayed, waiting and inconclusive jobs in Redis", async () => {
  const record = outboxRecord();
  for (const state of ["active", "delayed", "waiting", "waiting-children", "prioritized", "unknown"]) {
    const claims = [];
    const prisma = {
      outbox: {
        async updateMany(change) {
          claims.push(change);
          return { count: 1 };
        },
      },
    };
    const queue = {
      async getJob(id) {
        assert.equal(id, contextCollectionJobId(record.collectionId));
        return { getState: async () => state };
      },
      async add() { assert.fail("Only a missing job may be republished"); },
    };
    assert.equal(await reconcileContextDelivery(prisma, queue, record), state);
    assert.equal(claims.length, 2);
    assert.equal(claims[1].where.claimToken, claims[0].data.claimToken);
    assert.equal(claims[1].data.claimToken, null);
  }
});
