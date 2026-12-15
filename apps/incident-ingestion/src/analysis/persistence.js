import { isUuid, processEvidence } from "./process.js";

export async function processCollection(prisma, collectionId, overrides = {}) {
  if (!isUuid(collectionId)) throw new TypeError("Expected a collection UUID");
  // A Prisma include can issue separate SELECTs. Pin both to the same MVCC
  // snapshot, then release the transaction before CPU work and insert races.
  const snapshot = await prisma.$transaction((tx) => tx.incidentContext.findUniqueOrThrow({
    where: { collectionId },
    include: { incident: { select: {
      id: true, title: true, service: true, severity: true, status: true, startedAt: true, resolvedAt: true,
    } } },
  }), { isolationLevel: "RepeatableRead" });
  const analysis = processEvidence(snapshot, overrides);
  const { inputHash, processorVersion } = analysis;
  const table = prisma.incidentEvidenceAnalysis;
  await table.createMany({ data: [analysis], skipDuplicates: true });
  return table.findUniqueOrThrow({
    where: { collectionId_processorVersion_inputHash: { collectionId, processorVersion, inputHash } },
  });
}
