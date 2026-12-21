import { randomUUID } from "node:crypto";
import { DelayedError, UnrecoverableError } from "bullmq";
import { prisma } from "../config/database.js";
import { CONTEXT_COLLECTION_ATTEMPTS, contextCollectionJobId } from "../queue/contextQueue.js";
import { collectionError, positiveInteger, shouldRetryCollectionError } from "./contextCollector.js";
import { finalizeCollection, settleCollection } from "./contextFinalization.js";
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
  writeContextSnapshot,
} from "./contextSnapshot.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function claimCollection(prismaClient, collectionId, incidentId, leaseMs) {
  return prismaClient.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw`
      WITH owned AS MATERIALIZED (
        SELECT "status", "collectionAttempts", "collectionLeaseExpiresAt"
        FROM "Outbox" WHERE "collectionId" = ${collectionId}::uuid AND "incidentId" = ${incidentId}::uuid
          AND "collectionFinalizedAt" IS NULL AND "collectionFailureCode" IS NULL
        FOR UPDATE
      )
      SELECT *, clock_timestamp() AT TIME ZONE 'UTC' AS "now" FROM owned
    `;
    if (!row) return {};
    if (row.collectionLeaseExpiresAt > row.now) return { retryAt: row.collectionLeaseExpiresAt };
    if (row.collectionAttempts >= CONTEXT_COLLECTION_ATTEMPTS) {
      await settleCollection(tx, { collectionId, incidentId }, "context_attempts_exhausted");
      return {};
    }
    const claimToken = randomUUID();
    const leaseExpiresAt = new Date(row.now.getTime() + leaseMs);
    const attempt = row.collectionAttempts + 1;
    await tx.outbox.update({
      where: { collectionId },
      data: {
        collectionClaimToken: claimToken, collectionLeaseExpiresAt: leaseExpiresAt, collectionAttempts: attempt,
        ...(row.status === "PENDING" && {
          status: "DISPATCHED", dispatchedAt: row.now, lastError: null, claimToken: null, leaseExpiresAt: null,
        }),
      },
    });
    return { claimToken, attempt, leaseExpiresAt };
  }, { isolationLevel: "ReadCommitted" });
}

async function withCollectionClaim(prismaClient, collectionId, claimToken, callback) {
  return prismaClient.$transaction(async (tx) => {
    const [owned] = await tx.$queryRaw`
      WITH owned AS MATERIALIZED (
        SELECT "id", "collectionLeaseExpiresAt" FROM "Outbox" WHERE "collectionId" = ${collectionId}::uuid
          AND "collectionClaimToken" = ${claimToken}::uuid AND "collectionFinalizedAt" IS NULL
        FOR UPDATE
      )
      SELECT "id" FROM owned WHERE "collectionLeaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
    `;
    return owned ? callback(tx) : null;
  }, { isolationLevel: "ReadCommitted" });
}

export async function processContextCollectionJob(job, options = {}) {
  try {
    return await collectContext(job, options);
  } catch (error) {
    if (!options.durable || error instanceof DelayedError) throw error;
    if (error instanceof UnrecoverableError) {
      const code = error.message === "context_attempts_exhausted" ? error.message : "context_permanent_failure";
      throw Object.assign(new UnrecoverableError(code), { code });
    }
    const code = "context_collection_retry";
    throw Object.assign(new Error(code), { code });
  }
}

async function collectContext(job, {
  prismaClient = prisma,
  logger = console,
  collectMetrics = collectPrometheusMetrics,
  collectLogs = collectLokiLogs,
  collectTraces = collectJaegerTraces,
  capturedAt = new Date(),
  fetchImpl = globalThis.fetch,
  env = process.env,
  finalize,
  durable = false,
  token,
} = {}) {
  const { incidentId, collectionId } = job?.data ?? {};
  if (typeof incidentId !== "string" || !UUID_PATTERN.test(incidentId) ||
      typeof collectionId !== "string" || !UUID_PATTERN.test(collectionId)) {
    throw new UnrecoverableError("Context collection job requires valid incidentId and collectionId UUIDs");
  }
  if (job.id !== contextCollectionJobId(collectionId)) {
    throw new UnrecoverableError("Context collection job ID does not match collectionId");
  }

  const completed = { incidentId, collectionId, accepted: true };
  const leaseMs = Math.max(10_000, positiveInteger(env, "CONTEXT_COLLECTION_LEASE_MS", 75_000, 600_000));
  const claim = durable ? await claimCollection(prismaClient, collectionId, incidentId, leaseMs) : null;
  if (claim?.retryAt) {
    if (!token) throw new Error("Collection already has an active claim");
    await job.moveToDelayed(Math.max(Date.now(), claim.retryAt.getTime()) + 250, token);
    throw new DelayedError();
  }
  if (durable && !claim.claimToken) return completed;
  const withClaim = (callback) => withCollectionClaim(prismaClient, collectionId, claim.claimToken, callback);

  let incident;
  const reserve = async (client) => {
    incident = await client.incident.findUnique({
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
    return reserveContextSnapshot(client, {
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
  };
  let snapshot;
  try {
    snapshot = await (durable ? withClaim(reserve) : reserve(prismaClient));
  } catch (error) {
    if (durable && error instanceof UnrecoverableError) {
      await withClaim((tx) => settleCollection(tx, { collectionId, incidentId }, "context_permanent_failure"));
    }
    throw error;
  }
  if (!snapshot) throw new Error("Collection claim expired before reservation");
  if (snapshot.finalizedAt) return { ...completed, status: snapshot.status };
  const window = { start: snapshot.windowStart, end: snapshot.windowEnd };
  const collectors = { metrics: collectMetrics, logs: collectLogs, traces: collectTraces };
  const pending = CONTEXT_SOURCES.filter((source) =>
    shouldRetryCollectionError(getSourceResult(snapshot, source).error)
  );
  const deadline = durable
    ? AbortSignal.timeout(Math.max(0, Math.min(leaseMs, claim.leaseExpiresAt.getTime() - Date.now()) - 5_000))
    : undefined;
  const fetchWithDeadline = deadline
    ? (url, options) => fetchImpl(url, {
      ...options, signal: options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
    })
    : fetchImpl;
  const outcomes = await Promise.allSettled(pending.map(async (source) => {
    const previous = getSourceResult(snapshot, source);
    const result = await collectors[source](incident, {
      window: { start: new Date(window.start), end: new Date(window.end) },
      capturedAt: new Date(snapshot.capturedAt),
      previous: resultUsesWindow(previous, window) ? previous : undefined,
      fetchImpl: fetchWithDeadline,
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
  const queueAttempt = (job.attemptsMade ?? 0) + 1;
  const attempt = claim?.attempt ?? queueAttempt;
  const lastAttempt = queueAttempt >= (job.opts?.attempts ?? 1) || attempt >= CONTEXT_COLLECTION_ATTEMPTS;
  const persisted = durable
    ? await withClaim(async (tx) => {
      const result = await writeContextSnapshot(tx, snapshot, incoming, {
        lastAttempt,
        finalize: (transaction, collected) => {
          const retryable = CONTEXT_SOURCES.some((source) => shouldRetryCollectionError(getSourceResult(collected, source).error));
          return (finalize ?? finalizeCollection)(transaction, collected, {
            failureCode: collected.status === "FAILED"
              ? retryable ? "context_attempts_exhausted" : "context_permanent_failure"
              : undefined,
          });
        },
      });
      await tx.outbox.updateMany({
        where: { collectionId, collectionClaimToken: claim.claimToken },
        data: { collectionClaimToken: null, collectionLeaseExpiresAt: null },
      });
      return result;
    })
    : await persistContextSnapshot(prismaClient, snapshot, incoming, { lastAttempt, finalize });
  if (!persisted) throw new Error("Collection claim expired before persistence");
  const retrySources = CONTEXT_SOURCES.filter((source) =>
    shouldRetryCollectionError(getSourceResult(persisted, source).error)
  );

  logger.info("Context collection attempt persisted", {
    jobId: job.id,
    incidentId,
    collectionId,
    attempt,
    metricsStatus: persisted.metricsStatus,
    logsStatus: persisted.logsStatus,
    tracesStatus: persisted.tracesStatus,
    contextStatus: persisted.status,
    retrySources,
  });
  if (retrySources.length > 0) {
    if (durable && lastAttempt) throw new UnrecoverableError("context_attempts_exhausted");
    throw new Error(`Retryable context collection failures: ${retrySources.join(", ")}`);
  }
  return { ...completed, status: persisted.status };
}
