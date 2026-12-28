import { randomUUID } from "node:crypto";
import { compatibleMemory, embeddingVersion } from "./verified.js";
import { dimensions, documents, localEmbed, model, origin, provider, trustedKind, vectorLiteral } from "./space.js";

const maxAttempts = 3;
const leaseMs = 60_000;

// Poll and claim independently of the execution transaction.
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

// The token, lease and validity checks must be on the write, including after slow inference.
async function publish(prisma, claim, hash, vector) {
  return prisma.$executeRaw`
    UPDATE "IncidentMemoryEmbedding" e
    SET state = 'READY', embedding = ${vector}::vector(384), provider = ${provider}, model = ${model},
        dimensions = ${dimensions}::int, "claimToken" = NULL, "leaseExpiresAt" = NULL,
        "updatedAt" = clock_timestamp()
    FROM "IncidentMemory" m
    WHERE e."memoryId" = ${claim.memoryId}::uuid AND e.version = ${claim.version}
      AND e.state = 'PROCESSING' AND e."claimToken" = ${claim.claimToken}::uuid
      AND e."leaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
      AND m.id = e."memoryId" AND e."inputHash" = ${hash} AND e."inputHash" = m."contentHash"
      AND NOT EXISTS (SELECT 1 FROM "IncidentMemoryInvalidation" i WHERE i."memoryId" = m.id)`;
}

async function fail(prisma, claim, attempts, failureCode) {
  const unavailable = failureCode === "MODEL_UNAVAILABLE";
  const terminal = !unavailable && (attempts >= maxAttempts || failureCode === "INVALID_MEMORY");
  const now = new Date();
  await prisma.incidentMemoryEmbedding.updateMany({
    where: {
      memoryId: claim.memoryId, version: claim.version, state: "PROCESSING",
      claimToken: claim.claimToken, leaseExpiresAt: { gt: now },
    },
    data: {
      state: terminal ? "FAILED" : "PENDING", claimToken: null, leaseExpiresAt: null, failureCode,
      attempts: unavailable ? { decrement: 1 } : undefined,
      availableAt: new Date(now.getTime() + (unavailable ? 60_000 : 5_000 * 2 ** (attempts - 1))),
    },
  });
}

export async function runEmbeddingBatch(prisma, { enabled = false, profile = "local", limit = 8, embed = localEmbed } = {}) {
  if (enabled !== true) return { status: "DISABLED" };
  if (!Number.isInteger(limit) || limit < 1 || limit > 32) throw new RangeError("Invalid batch size");
  const memory = compatibleMemory(profile);
  const summary = { status: "OK", claimed: 0, ready: 0, failed: 0 };
  try {
    const now = new Date();
    const rows = await prisma.incidentMemoryEmbedding.findMany({
      where: { memory, version: embeddingVersion, OR: [
        { state: "PENDING", availableAt: { lte: now } },
        { state: "PROCESSING", leaseExpiresAt: { lte: now } },
      ] },
      orderBy: [{ availableAt: "asc" }, { memoryId: "asc" }], take: limit,
      select: { memoryId: true },
    });
    for (const { memoryId } of rows) {
      const claim = await claimEmbedding(prisma, memoryId, profile);
      if (!claim) continue;
      summary.claimed++;
      const job = await prisma.incidentMemoryEmbedding.findFirst({
        where: { memoryId, version: claim.version, claimToken: claim.claimToken, memory },
        include: { memory: { include: origin } },
      });
      if (!job) continue;
      const kind = trustedKind(job.memory);
      if (!kind || job.inputHash !== job.memory.contentHash) {
        await fail(prisma, claim, job.attempts, "INVALID_MEMORY");
        summary.failed++;
        continue;
      }
      let vector;
      try {
        vector = vectorLiteral(await embed(documents[kind]));
      } catch (error) {
        const missing = error?.code === "MODEL_UNAVAILABLE";
        await fail(prisma, claim, job.attempts, missing ? "MODEL_UNAVAILABLE" : "EMBEDDING_FAILED");
        if (missing) return { ...summary, status: "MODEL_UNAVAILABLE" };
        summary.failed++;
        continue;
      }
      summary.ready += await publish(prisma, claim, job.inputHash, vector);
    }
    return summary;
  } catch {
    // An unknown commit outcome is resolved by the next poll or an expired lease.
    return { ...summary, status: "DATABASE_UNAVAILABLE" };
  }
}
