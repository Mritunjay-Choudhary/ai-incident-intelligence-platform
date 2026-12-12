import IORedis from "ioredis";
import { Queue } from "bullmq";

export const CONTEXT_QUEUE_NAME = "incident-context-collection";

export function createRedisConnection({ worker = false } = {}) {
  return new IORedis(process.env.REDIS_URL ?? "redis://redis:6379", {
    // BullMQ workers require null; queue producers should fail promptly so
    // their Outbox leases can be released while Redis is unavailable.
    maxRetriesPerRequest: worker ? null : 1,
    enableReadyCheck: true,
    connectTimeout: 10_000,
  });
}

export function createContextQueue(connection = createRedisConnection()) {
  return {
    connection,
    queue: new Queue(CONTEXT_QUEUE_NAME, { connection }),
  };
}

export function contextCollectionJobId(collectionId) {
  // BullMQ reserves ':' in custom job IDs.
  return `context-${collectionId}`;
}

export async function enqueueContextCollection(queue, { incidentId, collectionId }) {
  return queue.add(
    "collect-incident-context",
    { incidentId, collectionId },
    {
      jobId: contextCollectionJobId(collectionId),
      attempts: 5,
      backoff: { type: "exponential", delay: 2_000 },
      removeOnComplete: false,
      removeOnFail: false,
    }
  );
}
