import { Worker } from "bullmq";
import { prisma } from "../config/database.js";
import {
  CONTEXT_QUEUE_NAME,
  createContextQueue,
  createRedisConnection,
} from "../queue/contextQueue.js";
import { runOutboxDispatcher } from "./contextDispatcher.js";
import { processContextCollectionJob } from "./contextJobProcessor.js";
import { finalizeCollection, runContextReconciliation } from "./contextFinalization.js";
import { pipelineConfiguration, runPipelineWorker } from "./pipelineStages.js";

async function startWorker() {
  const policy = pipelineConfiguration(process.env);
  await prisma.$connect();

  const { queue: contextQueue, connection: dispatcherConnection } = createContextQueue();
  const workerConnection = createRedisConnection({ worker: true });
  const abortController = new AbortController();
  const worker = new Worker(
    CONTEXT_QUEUE_NAME,
    (job) => processContextCollectionJob(job, { finalize: finalizeCollection }),
    { connection: workerConnection }
  );

  worker.on("error", (error) => {
    console.error("Context BullMQ worker error", {
      errorCode: error?.code ?? error?.name ?? "unknown",
      error: error?.message?.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, "[redacted-url]").slice(0, 500),
    });
  });
  worker.on("failed", (job, error) => {
    console.error("Context collection job failed", {
      jobId: /^context-[0-9a-f-]{36}$/i.test(job?.id) ? job.id : undefined,
      attemptsMade: job?.attemptsMade,
      maxAttempts: job?.opts?.attempts,
      errorCode: /^[a-z0-9_]{1,40}$/i.test(error?.code ?? error?.name)
        ? (error.code ?? error.name)
        : "unknown",
    });
  });

  const dispatcher = runOutboxDispatcher({
    queue: contextQueue,
    signal: abortController.signal,
  });
  const reconciliation = runContextReconciliation({ prisma, queue: contextQueue, signal: abortController.signal });
  const pipeline = Array.from({ length: policy.concurrency }, () =>
    runPipelineWorker({ prisma, policy, signal: abortController.signal }));

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received; closing context worker`);
    abortController.abort();
    await Promise.allSettled([dispatcher, reconciliation, ...pipeline, worker.close()]);
    await contextQueue.close();
    await Promise.allSettled([dispatcherConnection.quit(), workerConnection.quit()]);
    await prisma.$disconnect();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  console.log("Context dispatcher and BullMQ worker started");
}

startWorker().catch(async (error) => {
  console.error("Failed to start context worker", {
    errorCode: error?.code ?? error?.name ?? "unknown",
    error: error?.message?.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, "[redacted-url]").slice(0, 500),
  });
  await prisma.$disconnect().catch(() => {});
  process.exitCode = 1;
});
