import { prisma } from "../config/database.js";
import { contextCollectionJobId } from "../queue/contextQueue.js";
import { collectPrometheusMetrics } from "./prometheusMetricsCollector.js";
import { overallContextStatus, persistContextSnapshot } from "./contextSnapshot.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function processContextCollectionJob(job, {
  prismaClient = prisma,
  logger = console,
  collectMetrics = collectPrometheusMetrics,
  capturedAt = new Date(),
} = {}) {
  const { incidentId, collectionId } = job?.data ?? {};
  if (!UUID_PATTERN.test(incidentId ?? "") || !UUID_PATTERN.test(collectionId ?? "")) {
    throw new Error("Context collection job requires valid incidentId and collectionId UUIDs");
  }

  if (job.id !== contextCollectionJobId(collectionId)) {
    throw new Error("Context collection job ID does not match collectionId");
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
  if (!incident) throw new Error(`Incident not found for context collection job ${job.id}`);

  const metrics = await collectMetrics(incident, { capturedAt });
  const window = metrics.data?.window;
  if (!window?.start || !window?.end) {
    throw new Error("Prometheus collector did not return a valid collection window");
  }

  const logsError = { code: "collector_not_implemented", message: "Loki collection is not implemented" };
  const tracesError = { code: "collector_not_implemented", message: "Jaeger collection is not implemented" };
  const snapshot = {
    collectionId,
    incidentId,
    capturedAt,
    windowStart: new Date(window.start),
    windowEnd: new Date(window.end),
    status: overallContextStatus({
      metricsStatus: metrics.status,
      metricsError: metrics.error,
      logsStatus: "FAILED",
      tracesStatus: "FAILED",
    }),
    metricsStatus: metrics.status,
    logsStatus: "FAILED",
    tracesStatus: "FAILED",
    metricsData: metrics.data,
    logsData: null,
    tracesData: null,
    metricsError: metrics.error,
    logsError,
    tracesError,
  };
  const persisted = await persistContextSnapshot(prismaClient, snapshot);

  logger.info("Context collection job received", {
    jobId: job.id,
    incidentId,
    collectionId,
    service: incident.service,
    metricsStatus: persisted.metricsStatus,
    contextStatus: persisted.status,
  });
  return { incidentId, collectionId, accepted: true, status: persisted.status };
}
