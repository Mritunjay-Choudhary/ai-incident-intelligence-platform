import IORedis from "ioredis";
import { Queue } from "bullmq";

export const CONTEXT_QUEUE_NAME = "incident-context-collection";
export const CONTEXT_COLLECTION_ATTEMPTS = 5;
const producerConnections = new WeakMap();

export function createRedisConnection({ worker = false } = {}) {
  return new IORedis(process.env.REDIS_URL ?? "redis://redis:6379", {
    // BullMQ workers require null; queue producers should fail promptly so
    // their Outbox leases can be released while Redis is unavailable.
    maxRetriesPerRequest: worker ? null : 1,
    enableReadyCheck: true,
    connectTimeout: 10_000,
    ...(!worker && { commandTimeout: 1_500 }),
  });
}

export function createContextQueue(connection = createRedisConnection()) {
  const queue = new Queue(CONTEXT_QUEUE_NAME, { connection, streams: { events: { maxLen: 2_000 } } });
  producerConnections.set(queue, connection);
  return { connection, queue };
}

export function requireContextQueueReady(queue) {
  const connection = producerConnections.get(queue);
  if (connection && connection.status !== "ready") throw new Error("Context queue is unavailable");
}

export function contextCollectionJobId(collectionId) {
  // BullMQ reserves ':' in custom job IDs.
  return `context-${collectionId}`;
}

export async function enqueueContextCollection(queue, { incidentId, collectionId }, attempts = CONTEXT_COLLECTION_ATTEMPTS) {
  requireContextQueueReady(queue);
  return queue.add(
    "collect-incident-context",
    { incidentId, collectionId },
    {
      jobId: contextCollectionJobId(collectionId),
      attempts,
      backoff: { type: "exponential", delay: 2_000, jitter: 0.5 },
      removeOnComplete: { age: 86_400, count: 1_000 },
      removeOnFail: { age: 259_200, count: 2_000 },
    }
  );
}
