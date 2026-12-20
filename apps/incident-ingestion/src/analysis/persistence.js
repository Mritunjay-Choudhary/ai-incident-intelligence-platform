import { isUuid, processEvidence } from "./process.js";

export async function processCollection(prisma, collectionId, overrides = {}, transaction) {
  if (!isUuid(collectionId)) throw new TypeError("Expected a collection UUID");
  // A Prisma include can issue separate SELECTs. Pin both to the same MVCC
  // snapshot. The worker supplies its transaction for the durable handoff.
  const load = (tx) => tx.incidentContext.findUniqueOrThrow({
    where: { collectionId },
    include: { incident: { select: {
      id: true, title: true, service: true, severity: true, status: true, startedAt: true, resolvedAt: true,
    } } },
  });
  const snapshot = transaction ? await load(transaction) :
    await prisma.$transaction(load, { isolationLevel: "RepeatableRead" });
  const analysis = processEvidence(snapshot, overrides);
  const { inputHash, processorVersion } = analysis;
  const table = (transaction ?? prisma).incidentEvidenceAnalysis;
  await table.createMany({ data: [analysis], skipDuplicates: true });
  return table.findUniqueOrThrow({
    where: { collectionId_processorVersion_inputHash: { collectionId, processorVersion, inputHash } },
  });
}
