import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { prisma, transactionOptions } from "../config/database.js";
import { contextCollectionJobId, enqueueContextCollection, requireContextQueueReady } from "../queue/contextQueue.js";
import { positiveInteger } from "./contextCollector.js";

const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_LEASE_MS = 60_000;
const POLL_MS = 2_000;
export const OUTBOX_DISPATCH_ATTEMPTS = 12;

function markOperation(error, operation) {
  if (error && typeof error === "object" && !error.dispatcherOperation) {
    Object.defineProperty(error, "dispatcherOperation", { value: operation, configurable: true });
  }
  return error;
}

export async function claimPendingOutboxRecords({
  prismaClient = prisma,
  batchSize = DEFAULT_BATCH_SIZE,
  leaseMs = DEFAULT_LEASE_MS,
  now = new Date(),
} = {}) {
  return prismaClient.$transaction(async (transaction) => {
    let records;
    try {
      records = await transaction.$queryRaw`
        SELECT "id", "incidentId", "collectionId", "attemptCount", "collectionRepairAttempts"
        FROM "Outbox"
        WHERE "status" = 'PENDING' AND "collectionFailureCode" IS NULL AND "collectionFinalizedAt" IS NULL
          AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= ${now})
        ORDER BY "createdAt" ASC, "id" ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      `;
    } catch (error) {
      throw markOperation(error, "outbox.select-pending-skip-locked");
    }

    const claimed = [];
    for (const record of records) {
      const claimToken = randomUUID();
      // An exhausted row can still be probed for an ambiguously published job.
      const limit = OUTBOX_DISPATCH_ATTEMPTS + Number(record.collectionRepairAttempts > 0);
      const attemptCount = Math.min(limit, record.attemptCount + 1);
      const result = await transaction.outbox.updateMany({
        where: { id: record.id, status: "PENDING" },
        data: {
          claimToken,
          leaseExpiresAt: new Date(now.getTime() + leaseMs),
          lastAttemptAt: now,
        },
      });
      if (result.count === 1) {
        claimed.push({ ...record, claimToken, attemptCount, probeOnly: record.attemptCount >= limit });
      }
    }
    return claimed;
  }, transactionOptions).catch((error) => {
    throw markOperation(error, "outbox.claim-transaction");
  });
}

function dispatchRetryAt(now, attempts) {
  const delay = Math.min(300_000, POLL_MS * 2 ** Math.min(attempts - 1, 8));
  return new Date(now.getTime() + Math.round(delay * (0.75 + Math.random() * 0.25)));
}

export async function dispatchOutboxRecord({
  record,
  prismaClient = prisma,
  queue,
  logger = console,
  onPublicationError,
  now = new Date(),
}) {
  const where = { id: record.id, status: "PENDING", claimToken: record.claimToken };
  const clearClaim = { claimToken: null, leaseExpiresAt: null };
  if (!record.probeOnly) {
    const reserved = await prismaClient.outbox.updateMany({
      where: { ...where, leaseExpiresAt: { gt: now } },
      data: { attemptCount: record.attemptCount ?? 1 },
    });
    if (!reserved.count) return false;
  }
  let found = true;
  try {
    if (record.probeOnly) {
      requireContextQueueReady(queue);
      found = Boolean(await queue.getJob(contextCollectionJobId(record.collectionId)));
    } else {
      await enqueueContextCollection(queue, record);
    }
  } catch {
    onPublicationError?.();
    await prismaClient.outbox.updateMany({
      where,
      data: {
        claimToken: null,
        leaseExpiresAt: dispatchRetryAt(now, record.attemptCount ?? 1),
        lastError: "context_queue_unavailable",
      },
    });
    logger.warn("Context queue publication could not be confirmed", {
      collectionId: record.collectionId, code: "context_queue_unavailable",
    });
    return false;
  }

  if (!found) {
    await prismaClient.outbox.updateMany({
      where: { ...where, collectionAttempts: 0, collectionFinalizedAt: null },
      data: { ...clearClaim, collectionFailureCode: "context_dispatch_exhausted", lastError: null },
    });
    return false;
  }
  const updated = await prismaClient.outbox.updateMany({
    where, data: { ...clearClaim, status: "DISPATCHED", dispatchedAt: now, lastError: null },
  }).catch((error) => {
    throw markOperation(error, "outbox.mark-dispatched");
  });
  return updated.count === 1;
}

export async function dispatchPendingOutboxBatch(options = {}) {
  const { prismaClient = prisma, signal } = options;
  const records = await claimPendingOutboxRecords(options);
  let dispatched = 0;
  let next = 0;
  for (; next < records.length && !signal?.aborted; next += 1) {
    const record = records[next];
    if (await dispatchOutboxRecord({ ...options, record })) dispatched += 1;
  }
  if (next < records.length) {
    await prismaClient.outbox.updateMany({
      where: {
        status: "PENDING",
        OR: records.slice(next).map(({ id, claimToken }) => ({ id, claimToken })),
      },
      data: { claimToken: null, leaseExpiresAt: null },
    });
  }
  return { claimed: records.length, dispatched };
}

export async function runOutboxDispatcher({
  queue,
  signal,
  logger = console,
  dispatchBatch = dispatchPendingOutboxBatch,
  env = process.env,
  onIteration,
  onPublicationError,
} = {}) {
  const batchSize = positiveInteger(env, "OUTBOX_BATCH_SIZE", DEFAULT_BATCH_SIZE, 25);
  const maxIdle = Math.max(POLL_MS, positiveInteger(env, "OUTBOX_IDLE_MAX_MS", 8_000, 60_000));
  let delay = POLL_MS;
  while (!signal?.aborted) {
    try {
      const result = await dispatchBatch({ queue, logger, signal, batchSize, onPublicationError });
      onIteration?.(null, result);
      delay = result?.claimed ? POLL_MS : Math.min(delay * 2, maxIdle);
    } catch (error) {
      const failure = {
        operation: error?.dispatcherOperation ?? "outbox.dispatch-batch",
        code: /^(P\d{4}|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE)$/.test(error?.code) ? error.code : "outbox_dispatch_failed",
      };
      logger.error("Outbox dispatcher iteration failed", failure);
      onIteration?.(failure);
      delay = Math.min(delay * 2, maxIdle);
    }
    await wait(delay, undefined, { signal }).catch(() => {});
  }
}
