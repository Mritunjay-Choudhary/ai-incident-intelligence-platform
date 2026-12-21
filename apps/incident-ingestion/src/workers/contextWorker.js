import { pathToFileURL } from "node:url";
import { Worker } from "bullmq";
import { databasePool, disconnectDatabase, prisma } from "../config/database.js";
import {
  CONTEXT_QUEUE_NAME,
  createContextQueue,
  createRedisConnection,
} from "../queue/contextQueue.js";
import { runOutboxDispatcher } from "./contextDispatcher.js";
import { processContextCollectionJob } from "./contextJobProcessor.js";
import { finalizeCollection, runContextReconciliation } from "./contextFinalization.js";
import { pipelineConfiguration, runPipelineWorker } from "./pipelineStages.js";
import { startWorkerHealth } from "./workerHealth.js";

function workerInteger(name, fallback, min, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError(`Invalid ${name}`);
  return value;
}

function errorCode(error) {
  const code = error?.code ?? error?.name;
  return /^[a-z0-9_]{1,40}$/i.test(code) ? code : "unknown";
}

export async function startWorker({ policy = pipelineConfiguration(process.env), providerFactory } = {}) {
  const healthPort = workerInteger("WORKER_HEALTH_PORT", 3003, 1, 65_535);
  const drainMs = workerInteger("WORKER_DRAIN_MS", 50_000, 1_000, 450_000);
  await prisma.$connect();

  const { queue: contextQueue, connection: dispatcherConnection } = createContextQueue();
  contextQueue.on("error", (error) => {
    console.error("Context BullMQ queue error", { errorCode: errorCode(error) });
  });
  const workerConnection = createRedisConnection({ worker: true });
  const abortController = new AbortController();
  const { signal } = abortController;
  let health;
  try {
    health = await startWorkerHealth({
      prisma, pool: databasePool, signal, port: healthPort,
      host: process.env.WORKER_HEALTH_HOST ?? "127.0.0.1",
      redisReady: () => dispatcherConnection.status === "ready" && workerConnection.status === "ready",
    });
  } catch (error) {
    dispatcherConnection.disconnect();
    workerConnection.disconnect();
    throw error;
  }
  const worker = new Worker(
    CONTEXT_QUEUE_NAME,
    (job, token) => processContextCollectionJob(job, { finalize: finalizeCollection, durable: true, token }),
    { connection: workerConnection }
  );

  worker.on("error", (error) => {
    console.error("Context BullMQ worker error", { errorCode: errorCode(error) });
  });
  worker.on("failed", (job, error) => {
    health.recordJobFailure();
    console.error("Context collection job failed", {
      jobId: /^context-[0-9a-f-]{36}$/i.test(job?.id) ? job.id : undefined,
      attemptsMade: job?.attemptsMade,
      maxAttempts: job?.opts?.attempts,
      errorCode: errorCode(error),
    });
  });

  const dispatcher = runOutboxDispatcher({
    queue: contextQueue,
    signal,
    onIteration: (failure) => { if (failure) health.recordDispatchError(); },
    onPublicationError: health.recordDispatchError,
  });
  const reconciliation = runContextReconciliation({
    prisma, queue: contextQueue, signal, onIteration: health.recordReconciliation,
  });
  const pipeline = Array.from({ length: policy.concurrency }, () =>
    runPipelineWorker({ prisma, policy, signal, providerFactory }));

  async function drain() {
    abortController.abort();
    process.removeListener("SIGINT", onInterrupt);
    process.removeListener("SIGTERM", onTerminate);
    const outcomes = await Promise.allSettled([dispatcher, reconciliation, ...pipeline, worker.close(), health.close()]);
    try {
      await contextQueue.close();
    } finally {
      dispatcherConnection.disconnect();
      workerConnection.disconnect();
      await disconnectDatabase();
    }
    if (outcomes.some(({ status }) => status === "rejected")) throw new Error("Worker drain failed");
  }

  let closing;
  function shutdown(reason) {
    if (closing) return;
    console.log(`${reason} received; closing context worker`);
    const deadline = setTimeout(() => {
      console.error("Context worker drain deadline exceeded");
      process.exit(1);
    }, drainMs).unref();
    closing = drain().then(() => {
      console.log("Context worker drained");
    }, (error) => {
      console.error("Context worker drain failed", { errorCode: errorCode(error) });
      process.exitCode = 1;
    }).finally(() => clearTimeout(deadline));
  }
  const onInterrupt = () => shutdown("SIGINT");
  const onTerminate = () => shutdown("SIGTERM");
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  console.log("Context dispatcher and BullMQ worker started");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startWorker().catch(async (error) => {
    console.error("Failed to start context worker", { errorCode: errorCode(error) });
    await disconnectDatabase().catch(() => {});
    process.exitCode = 1;
  });
}
