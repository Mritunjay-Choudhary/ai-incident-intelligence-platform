import { prisma } from "../config/database.js";
import { contextCollectionJobId } from "../queue/contextQueue.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function processContextCollectionJob(job, {
  prismaClient = prisma,
  logger = console,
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
    select: { id: true },
  });
  if (!incident) throw new Error(`Incident not found for context collection job ${job.id}`);

  logger.info("Context collection job received", {
    jobId: job.id,
    incidentId,
    collectionId,
  });
  // Source collectors will be added in the next task.
  return { incidentId, collectionId, accepted: true };
}
