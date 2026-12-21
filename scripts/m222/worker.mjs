import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";
import { prisma } from "../../apps/incident-ingestion/src/config/database.js";
import { CONTEXT_QUEUE_NAME, createRedisConnection } from "../../apps/incident-ingestion/src/queue/contextQueue.js";
import { collectionError } from "../../apps/incident-ingestion/src/workers/contextCollector.js";
import { startWorker } from "../../apps/incident-ingestion/src/workers/contextWorker.js";
import { processContextCollectionJob } from "../../apps/incident-ingestion/src/workers/contextJobProcessor.js";
import { finalizeCollection } from "../../apps/incident-ingestion/src/workers/contextFinalization.js";
import { claimPipelineStage, pipelineConfiguration, processPipelineStage } from "../../apps/incident-ingestion/src/workers/pipelineStages.js";
import { mockProvider } from "../../apps/incident-ingestion/src/rca/contracts.js";

const require = createRequire(new URL("../../apps/incident-ingestion/package.json", import.meta.url));
const { Worker } = require("bullmq");
const target = new URL(process.env.DATABASE_URL);
assert.equal(target.hostname, "127.0.0.1");
assert.equal(target.pathname, "/m222_reliability");
assert.equal(target.password, "m222-disposable");
assert.equal(await prisma.incidentRemediationExecution.count(), 0);

const mode = process.argv[2];
const parked = (event) => {
  process.send(event);
  return wait(120_000).then(() => { throw new Error("Expected parent to interrupt child"); });
};
if (mode === "production") {
  await startWorker();
} else if (mode === "graceful_signal") {
  // Windows child.kill emulates SIGTERM with forced termination. Use Node's
  // exact signal handler for the drain check there. The parent uses SIGTERM on Unix.
  await startWorker();
  if (process.platform === "win32") {
    process.once("message", (message) => {
      assert.equal(message, "drain");
      process.disconnect();
      process.emit("SIGTERM");
    });
  }
} else if (mode === "stage_claim") {
  await claimPipelineStage(prisma);
  await parked("stage_claimed");
} else if (mode === "provider_in_flight") {
  const stage = await claimPipelineStage(prisma);
  assert.equal(stage.kind, "RCA");
  await processPipelineStage(prisma, stage, {
    policy: { ...pipelineConfiguration({}), enabled: true, dailyRequestLimit: 1 },
    providerFactory: () => mockProvider(() => parked("provider_sent")),
  });
} else {
  assert.ok(["before_commit", "after_commit", "success", "partial", "retry", "permanent"].includes(mode));
  const failed = (retryable) => () => ({
    status: "FAILED", data: null, error: collectionError(retryable ? "http_503" : "http_400", "Synthetic source response", retryable),
  });
  const empty = () => ({ status: "EMPTY", data: null });
  const worker = new Worker(CONTEXT_QUEUE_NAME, async (job, token) => {
    const finalize = async (tx, snapshot, options) => {
      const persisted = await finalizeCollection(tx, snapshot, options);
      if (mode === "before_commit") await parked("ready_to_commit");
      return persisted;
    };
    const result = await processContextCollectionJob(job, {
      prismaClient: prisma, durable: true, token, finalize, collectMetrics: empty,
      collectLogs: mode === "retry" || mode === "partial" ? failed(true) : mode === "permanent" ? failed(false) : empty,
      collectTraces: empty,
    });
    if (mode === "after_commit") await parked("committed");
    return result;
  }, { connection: createRedisConnection({ worker: true }), stalledInterval: 1_000, lockDuration: 5_000 });
  worker.on("error", () => {});
  await worker.waitUntilReady();
}
