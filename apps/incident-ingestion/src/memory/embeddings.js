import { randomUUID } from "node:crypto";
import { compatibleMemory, embeddingVersion } from "./verified.js";

const maxAttempts = 3;
const leaseMs = 60_000;

// A future worker polls the state/time indexes and claims by key. No external
// call, queue publication or vector write belongs in the recovery transaction.
export async function claimEmbedding(prisma, memoryId, profile, now = new Date()) {
  const table = prisma.incidentMemoryEmbedding;
  const key = { memoryId, version: embeddingVersion };
  const expired = { state: "PROCESSING", leaseExpiresAt: { lte: now } };
  const memory = compatibleMemory(profile);
  const claimToken = randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const { count } = await table.updateMany({
    where: {
      ...key, memory, attempts: { lt: maxAttempts },
      OR: [{ state: "PENDING", availableAt: { lte: now } }, expired],
    },
    data: { state: "PROCESSING", attempts: { increment: 1 }, claimToken, leaseExpiresAt, failureCode: null },
  });
  if (count === 1) return { ...key, claimToken, leaseExpiresAt };
  await table.updateMany({
    where: { ...key, memory, ...expired, attempts: { gte: maxAttempts } },
    data: { state: "FAILED", claimToken: null, leaseExpiresAt: null, failureCode: "LEASE_EXHAUSTED" },
  });
  return null;
}
