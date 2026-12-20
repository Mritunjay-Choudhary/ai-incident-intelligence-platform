import { UnrecoverableError } from "bullmq";
import { prisma } from "../config/database.js";
import { contextCollectionJobId } from "../queue/contextQueue.js";
import { collectionError, shouldRetryCollectionError } from "./contextCollector.js";
import { deriveCollectionWindow, getCollectionWindowConfig } from "./contextWindow.js";
import { collectJaegerTraces } from "./jaegerTracesCollector.js";
import { collectLokiLogs } from "./lokiLogsCollector.js";
import { collectPrometheusMetrics } from "./prometheusMetricsCollector.js";
import {
  CONTEXT_SOURCES,
  getSourceResult,
  persistContextSnapshot,
  reserveContextSnapshot,
  resultUsesWindow,
} from "./contextSnapshot.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function processContextCollectionJob(job, {
  prismaClient = prisma,
  logger = console,
  collectMetrics = collectPrometheusMetrics,
  collectLogs = collectLokiLogs,
  collectTraces = collectJaegerTraces,
  capturedAt = new Date(),
  fetchImpl = globalThis.fetch,
  env = process.env,
  finalize,
} = {}) {
  const { incidentId, collectionId } = job?.data ?? {};
  if (typeof incidentId !== "string" || !UUID_PATTERN.test(incidentId) ||
      typeof collectionId !== "string" || !UUID_PATTERN.test(collectionId)) {
    throw new UnrecoverableError("Context collection job requires valid incidentId and collectionId UUIDs");
  }

  if (job.id !== contextCollectionJobId(collectionId)) {
    throw new UnrecoverableError("Context collection job ID does not match collectionId");
  }

  const incident = await prismaClient.incident.findUnique({
    where: { id: incidentId },
    select: {
      id: true,
      service: true,
      startedAt: true,
      status: true,
      resolvedAt: true,
      alerts: { select: { alert: { select: { startsAt: true } } } },
    },
  });
  if (!incident) throw new UnrecoverableError("Incident not found for context collection job");

  const snapshot = await reserveContextSnapshot(prismaClient, {
    collectionId,
    incidentId,
    capturedAt,
    deriveWindow: () => {
      try {
        if (!Number.isFinite(capturedAt.getTime())) throw new Error("Capture timestamp is invalid");
        return deriveCollectionWindow(incident, capturedAt, getCollectionWindowConfig(env));
      } catch (error) {
        throw new UnrecoverableError(error.message);
      }
    },
  });
  if (snapshot.finalizedAt) return { incidentId, collectionId, accepted: true, status: snapshot.status };
  const window = { start: snapshot.windowStart, end: snapshot.windowEnd };
  const collectors = { metrics: collectMetrics, logs: collectLogs, traces: collectTraces };
  const pending = CONTEXT_SOURCES.filter((source) =>
    shouldRetryCollectionError(getSourceResult(snapshot, source).error)
  );
  const outcomes = await Promise.allSettled(pending.map(async (source) => {
    const previous = getSourceResult(snapshot, source);
    const result = await collectors[source](incident, {
      window: { start: new Date(window.start), end: new Date(window.end) },
      capturedAt: new Date(snapshot.capturedAt),
      previous: resultUsesWindow(previous, window) ? previous : undefined,
      fetchImpl,
      env,
    });
    if (!["SUCCESS", "EMPTY", "FAILED"].includes(result?.status) || !resultUsesWindow(result, window)) {
      throw new Error("Collector returned an invalid result");
    }
    return result;
  }));
  const incoming = Object.fromEntries(pending.map((source, index) => {
    const outcome = outcomes[index];
    return [source, outcome.status === "fulfilled" ? outcome.value : {
      status: "FAILED",
      data: null,
      error: collectionError("collector_failed", "Source collector failed unexpectedly", true),
    }];
  }));
  const lastAttempt = (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1);
  const persisted = await persistContextSnapshot(prismaClient, snapshot, incoming, { lastAttempt, finalize });
  const retrySources = CONTEXT_SOURCES.filter((source) =>
    shouldRetryCollectionError(getSourceResult(persisted, source).error)
  );

  logger.info("Context collection attempt persisted", {
    jobId: job.id,
    incidentId,
    collectionId,
    attempt: (job.attemptsMade ?? 0) + 1,
    metricsStatus: persisted.metricsStatus,
    logsStatus: persisted.logsStatus,
    tracesStatus: persisted.tracesStatus,
    contextStatus: persisted.status,
    retrySources,
  });
  if (retrySources.length > 0) {
    throw new Error(`Retryable context collection failures: ${retrySources.join(", ")}`);
  }
  return { incidentId, collectionId, accepted: true, status: persisted.status };
}
