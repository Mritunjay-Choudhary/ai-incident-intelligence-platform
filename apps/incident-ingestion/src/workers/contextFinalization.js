import { setTimeout as wait } from "node:timers/promises";
import { contextCollectionJobId, enqueueContextCollection } from "../queue/contextQueue.js";
import { collectionError } from "./contextCollector.js";
import { CONTEXT_SOURCES, getSourceResult, persistContextSnapshot } from "./contextSnapshot.js";
import { enqueuePipelineStage } from "./pipelineStages.js";

export async function finalizeCollection(tx, snapshot) {
  const finalizedAt = new Date();
  const { collectionId, incidentId } = snapshot;
  const finalized = await tx.outbox.updateMany({
    where: { collectionId, incidentId, collectionFinalizedAt: null, incident: { pipelineEligible: true } },
    data: { collectionFinalizedAt: finalizedAt },
  });
  if (!finalized.count) return snapshot;
  const persisted = await tx.incidentContext.update({
    where: { collectionId }, data: { finalizedAt },
  });
  await enqueuePipelineStage(tx, persisted, "ANALYSIS", persisted.id);
  return persisted;
}

export async function reconcileContextDelivery(prisma, queue, record) {
  const { collectionId, incidentId } = record;
  const job = await queue.getJob(contextCollectionJobId(collectionId));
  if (!job) {
    // The existing job ID also covers concurrent dispatchers and Redis recovery.
    await enqueueContextCollection(queue, record);
    return;
  }
  if (!["failed", "completed"].includes(await job.getState())) return;

  const snapshot = await prisma.incidentContext.findUnique({ where: { collectionId } });
  if (!snapshot) {
    await prisma.outbox.updateMany({
      where: { collectionId, incidentId, collectionFinalizedAt: null, incident: { pipelineEligible: true } },
      data: { collectionFinalizedAt: new Date(), collectionFailureCode: "context_unavailable" },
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
  await persistContextSnapshot(prisma, snapshot, incoming, { lastAttempt: true, finalize: finalizeCollection });
}

export async function runContextReconciliation({ prisma, queue, signal, logger = console }) {
  let afterId;
  while (!signal.aborted) {
    try {
      const batch = await prisma.outbox.findMany({
        where: {
          status: "DISPATCHED", collectionFinalizedAt: null, incident: { pipelineEligible: true },
          ...(afterId && { id: { gt: afterId } }),
        },
        orderBy: { id: "asc" }, take: 25,
        select: { id: true, incidentId: true, collectionId: true },
      });
      for (const record of batch) {
        if (signal.aborted) break;
        try {
          await reconcileContextDelivery(prisma, queue, record);
        } catch {
          logger.warn("Context delivery reconciliation will retry", { collectionId: record.collectionId });
        }
      }
      afterId = batch.length === 25 ? batch.at(-1).id : undefined;
    } catch {
      logger.warn("Context delivery reconciliation will retry");
    }
    await wait(5_000, undefined, { signal }).catch(() => {});
  }
}
