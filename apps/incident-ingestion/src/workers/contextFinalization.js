import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  CONTEXT_COLLECTION_ATTEMPTS, contextCollectionJobId, enqueueContextCollection, requireContextQueueReady,
} from "../queue/contextQueue.js";
import { collectionError, positiveInteger } from "./contextCollector.js";
import { CONTEXT_SOURCES, getSourceResult, writeContextSnapshot } from "./contextSnapshot.js";
import { OUTBOX_DISPATCH_ATTEMPTS } from "./contextDispatcher.js";
import { enqueuePipelineStage } from "./pipelineStages.js";

export const CONTEXT_REPAIR_ATTEMPTS = 4;
const RECONCILE_INTERVAL_MS = 5_000;
const TERMINAL_JOB_STATES = new Set(["failed", "completed"]);

export async function finalizeCollection(tx, snapshot, { failureCode } = {}) {
  const finalizedAt = new Date();
  const { collectionId, incidentId } = snapshot;
  const finalized = await tx.outbox.updateMany({
    where: { collectionId, incidentId, collectionFinalizedAt: null },
    data: {
      collectionFinalizedAt: finalizedAt, collectionFailureCode: failureCode,
      collectionClaimToken: null, collectionLeaseExpiresAt: null,
    },
  });
  if (!finalized.count) return snapshot;
  const persisted = await tx.incidentContext.update({
    where: { collectionId }, data: { finalizedAt },
  });
  const incident = await tx.incident.findUnique({ where: { id: incidentId }, select: { pipelineEligible: true } });
  if (incident?.pipelineEligible) await enqueuePipelineStage(tx, persisted, "ANALYSIS", persisted.id);
  return persisted;
}

export async function settleCollection(tx, record, failureCode) {
  const { collectionId, incidentId } = record;
  const snapshot = await tx.incidentContext.findUnique({ where: { collectionId } });
  if (!snapshot) {
    await tx.outbox.updateMany({
      where: { collectionId, incidentId, collectionFinalizedAt: null },
      data: {
        collectionFinalizedAt: new Date(), collectionFailureCode: failureCode ?? "context_unavailable",
        collectionClaimToken: null, collectionLeaseExpiresAt: null,
      },
    });
    return;
  }

  const incoming = {};
  for (const source of CONTEXT_SOURCES) {
    const previous = getSourceResult(snapshot, source);
    if (previous.error?.code === "collection_pending") {
      incoming[source] = {
        ...previous, error: collectionError("collection_exhausted", "Collection ended before this source ran", false),
      };
    }
  }
  await writeContextSnapshot(tx, snapshot, incoming, {
    lastAttempt: true,
    finalize: (transaction, persisted) => finalizeCollection(transaction, persisted, {
      failureCode: persisted.status === "FAILED" ? failureCode ?? "context_unavailable" : undefined,
    }),
  });
}

const collectionIdle = (now) => ([
  { collectionLeaseExpiresAt: null }, { collectionLeaseExpiresAt: { lte: now } },
]);

async function settleDelivery(prisma, record, claimToken, failureCode) {
  return prisma.$transaction(async (tx) => {
    const [owned] = await tx.$queryRaw`
      WITH owned AS MATERIALIZED (
        SELECT "id", "leaseExpiresAt", "collectionLeaseExpiresAt" FROM "Outbox"
        WHERE "collectionId" = ${record.collectionId}::uuid
          AND "claimToken" = ${claimToken}::uuid AND "collectionFinalizedAt" IS NULL
        FOR UPDATE
      )
      SELECT "id" FROM owned
      WHERE "leaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
        AND ("collectionLeaseExpiresAt" IS NULL OR "collectionLeaseExpiresAt" <= clock_timestamp() AT TIME ZONE 'UTC')
    `;
    if (!owned) return "busy";
    await settleCollection(tx, record, failureCode);
    return "settled";
  }, { isolationLevel: "ReadCommitted" });
}

export async function reconcileContextDelivery(prisma, queue, record, {
  now = new Date(),
} = {}) {
  requireContextQueueReady(queue);
  const { collectionId, incidentId } = record;
  const claimToken = randomUUID();
  const claimed = await prisma.outbox.updateMany({
    where: {
      collectionId, incidentId, status: "DISPATCHED", collectionFinalizedAt: null,
      incident: { pipelineEligible: true },
      AND: [
        { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] },
        { OR: collectionIdle(now) },
      ],
    },
    data: { claimToken, leaseExpiresAt: new Date(now.getTime() + 30_000) },
  });
  if (!claimed.count) return "busy";

  let delay = RECONCILE_INTERVAL_MS;
  try {
    const where = { collectionId, claimToken, collectionFinalizedAt: null };
    const job = await queue.getJob(contextCollectionJobId(collectionId));
    if (job) {
      // "unknown" is inconclusive: a hash observed by getJob may have changed
      // before state lookup. A subsequent check must confirm absence.
      const state = await job.getState();
      if (TERMINAL_JOB_STATES.has(state)) return await settleDelivery(prisma, record, claimToken);
      return state;
    }

    const row = await prisma.outbox.findUniqueOrThrow({
      where: { collectionId },
      select: { collectionAttempts: true, collectionRepairAttempts: true },
    });
    const remaining = CONTEXT_COLLECTION_ATTEMPTS - row.collectionAttempts;
    if (remaining < 1 || row.collectionRepairAttempts >= CONTEXT_REPAIR_ATTEMPTS) {
      return await settleDelivery(prisma, record, claimToken,
        remaining < 1 ? "context_attempts_exhausted" : "context_delivery_exhausted");
    }

    // Count each possible publication once before Redis, even if its acknowledgement is lost.
    const reserved = await prisma.outbox.updateMany({
      where: {
        ...where, leaseExpiresAt: { gt: new Date() },
        collectionRepairAttempts: row.collectionRepairAttempts, OR: collectionIdle(new Date()),
      },
      data: { collectionRepairAttempts: { increment: 1 } },
    });
    if (!reserved.count) return "busy";
    delay = Math.round(RECONCILE_INTERVAL_MS * 2 ** row.collectionRepairAttempts * (0.75 + Math.random() * 0.25));
    await enqueueContextCollection(queue, record, remaining);
    return "republished";
  } finally {
    const releasedAt = Math.max(Date.now(), now.getTime());
    await prisma.outbox.updateMany({
      where: { collectionId, claimToken },
      data: { claimToken: null, leaseExpiresAt: new Date(releasedAt + delay) },
    });
  }
}

export async function recoverCollectionDispatch(prisma, queue, { collectionId, expectedAttemptCount }) {
  if (expectedAttemptCount !== OUTBOX_DISPATCH_ATTEMPTS) return false;
  requireContextQueueReady(queue);
  if (await queue.getJob(contextCollectionJobId(collectionId))) return false;
  const reopened = await prisma.outbox.updateMany({
    where: {
      collectionId, status: "PENDING", attemptCount: expectedAttemptCount,
      collectionFailureCode: "context_dispatch_exhausted", collectionFinalizedAt: null,
      claimToken: null, collectionClaimToken: null, collectionAttempts: 0, collectionRepairAttempts: 0,
      incident: { pipelineEligible: true, contexts: { none: { collectionId } } },
    },
    // This grants one additional publication without clearing the lifetime counters.
    data: { collectionFailureCode: null, leaseExpiresAt: null, collectionRepairAttempts: { increment: 1 } },
  });
  return reopened.count === 1;
}

export async function runContextReconciliation({ prisma, queue, signal, logger = console, env = process.env, onIteration }) {
  const batchSize = positiveInteger(env, "CONTEXT_RECONCILE_BATCH_SIZE", 25, 50);
  const maxIdle = Math.max(RECONCILE_INTERVAL_MS, positiveInteger(env, "CONTEXT_RECONCILE_IDLE_MAX_MS", 20_000, 60_000));
  let afterId;
  let delay = RECONCILE_INTERVAL_MS;
  while (!signal.aborted) {
    try {
      requireContextQueueReady(queue);
      const now = new Date();
      const batch = await prisma.outbox.findMany({
        where: {
          status: "DISPATCHED", collectionFinalizedAt: null, incident: { pipelineEligible: true },
          ...(afterId && { id: { gt: afterId } }),
          AND: [
            { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] },
            { OR: collectionIdle(now) },
          ],
        },
        orderBy: { id: "asc" }, take: batchSize,
        select: { id: true, incidentId: true, collectionId: true },
      });
      const outcomes = {};
      let stoppedAt;
      for (const record of batch) {
        if (signal.aborted) break;
        try {
          const state = await reconcileContextDelivery(prisma, queue, record);
          outcomes[state] = (outcomes[state] ?? 0) + 1;
        } catch {
          outcomes.error = (outcomes.error ?? 0) + 1;
          logger.warn("Context delivery reconciliation will retry", { collectionId: record.collectionId });
          stoppedAt = record.id;
          break;
        }
      }
      afterId = stoppedAt ?? (batch.length === batchSize ? batch.at(-1).id : undefined);
      onIteration?.(null, outcomes);
      delay = batch.length ? RECONCILE_INTERVAL_MS : Math.min(delay * 2, maxIdle);
    } catch {
      logger.warn("Context delivery reconciliation will retry");
      onIteration?.({ code: "context_reconciliation_unavailable" });
      delay = Math.min(delay * 2, maxIdle);
    }
    await wait(delay, undefined, { signal }).catch(() => {});
  }
}
