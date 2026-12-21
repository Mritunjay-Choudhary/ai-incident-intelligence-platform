import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";

const sampleIntervalMs = 15_000;

async function readBacklog(prisma) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '3000ms'`;
    return tx.$queryRaw`
      SELECT 'collection_backlog' AS metric, o."status"::text AS state, '' AS kind, count(*) AS value
      FROM "Outbox" o JOIN "Incident" i ON i.id = o."incidentId"
      WHERE o."collectionFinalizedAt" IS NULL AND o."collectionFailureCode" IS NULL AND i."pipelineEligible"
      GROUP BY o."status"
      UNION ALL
      SELECT 'collection_retrying', '', '', count(*)
      FROM "Outbox" o JOIN "Incident" i ON i.id = o."incidentId"
      WHERE o."collectionFinalizedAt" IS NULL AND o."collectionFailureCode" IS NULL AND i."pipelineEligible"
        AND (o."collectionLeaseExpiresAt" IS NULL OR o."collectionLeaseExpiresAt" <= CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
        AND (o."collectionAttempts" > 0 OR o."collectionRepairAttempts" > 0 OR o."lastError" = 'context_queue_unavailable')
      UNION ALL
      SELECT 'collection_failures_24h', '', '', count(*)
      FROM "Outbox"
      WHERE "status" IN ('PENDING', 'DISPATCHED')
        AND "collectionFinalizedAt" >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '24 hours'
        AND "collectionFailureCode" IS NOT NULL
      UNION ALL
      SELECT 'collection_dispatch_exhausted', '', '', count(*)
      FROM "Outbox"
      WHERE "status" = 'PENDING' AND "collectionFinalizedAt" IS NULL
        AND "collectionFailureCode" = 'context_dispatch_exhausted'
      UNION ALL
      SELECT 'pipeline_stages', "state"::text, "kind"::text, count(*)
      FROM "IncidentPipelineStage"
      WHERE "state" IN ('PENDING', 'PROCESSING', 'QUOTA_DEFERRED', 'FAILED', 'UNCERTAIN')
      GROUP BY "state", "kind"
      UNION ALL
      SELECT 'pipeline_retrying', '', "kind"::text, count(*)
      FROM "IncidentPipelineStage"
      WHERE ("state" = 'PENDING' AND "failureCount" > 0)
        OR ("state" = 'PROCESSING' AND "claimToken" IS NOT NULL AND "availableAt" <= CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      GROUP BY "kind"
    `;
  }, { maxWait: 1_000, timeout: 4_000 });
}

export async function startWorkerHealth({ prisma, pool, redisReady, signal, host, port }) {
  let rows = [];
  let sampledAt = 0;
  let collectionJobFailures = 0;
  let dispatchErrors = 0;
  let reconciliationErrors = 0;
  let republished = 0;
  const server = createServer({ requestTimeout: 5_000, keepAliveTimeout: 1_000 }, (request, response) => {
    const database = Date.now() - sampledAt < sampleIntervalMs * 2 + 5_000;
    const redis = redisReady();
    const ready = !signal.aborted && database && redis;
    response.setHeader("Cache-Control", "no-store");
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(ready ? 200 : 503, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ status: ready ? "ready" : "not_ready", database, redis }));
      return;
    }
    if (request.method === "GET" && request.url === "/metrics") {
      const lines = [
        `incident_worker_ready ${Number(ready)}`,
        `incident_worker_database_up ${Number(database)}`,
        `incident_worker_redis_up ${Number(redis)}`,
        `incident_worker_bullmq_job_failures_total ${collectionJobFailures}`,
        `incident_worker_dispatch_errors_total ${dispatchErrors}`,
        `incident_worker_reconciliation_errors_total ${reconciliationErrors}`,
        `incident_worker_collection_republished_total ${republished}`,
        `incident_worker_database_pool_connections ${pool.totalCount}`,
        `incident_worker_database_pool_waiters ${pool.waitingCount}`,
      ];
      if (database) {
        for (const { metric, state, kind, value } of rows) {
          const labels = [state && `state="${state.toLowerCase()}"`, kind && `kind="${kind.toLowerCase()}"`]
            .filter(Boolean).join(",");
          lines.push(`incident_worker_${metric}${labels ? `{${labels}}` : ""} ${value}`);
        }
      }
      response.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      response.end(`${lines.join("\n")}\n`);
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(port, host);
  await once(server, "listening");
  const sampling = (async () => {
    while (!signal.aborted) {
      try {
        rows = await readBacklog(prisma);
        sampledAt = Date.now();
      } catch {
        sampledAt = 0;
      }
      await wait(sampleIntervalMs, undefined, { signal }).catch(() => {});
    }
  })();
  return {
    recordJobFailure() { collectionJobFailures += 1; },
    recordDispatchError() { dispatchErrors += 1; },
    recordReconciliation(failure, result) {
      reconciliationErrors += failure ? 1 : result.error ?? 0;
      republished += result?.republished ?? 0;
    },
    async close() {
      await Promise.all([
        new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
        sampling,
      ]);
    },
  };
}
