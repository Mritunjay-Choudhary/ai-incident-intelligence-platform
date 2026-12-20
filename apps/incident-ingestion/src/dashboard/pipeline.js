import { missing } from "./shared.js";

const latest = [{ createdAt: "desc" }, { id: "desc" }];
const stageFields = { state: true, resultId: true, availableAt: true };

function collectionState(eligible, dispatch, snapshot) {
  if (dispatch?.collectionFailureCode) return "FAILED";
  if (snapshot?.finalizedAt) return snapshot.status === "FAILED" ? "FAILED" : "COMPLETED";
  if (snapshot) return eligible && dispatch ? "PROCESSING" : "RECORDED";
  return dispatch?.status === "DISPATCHED" ? "QUEUED" : dispatch ? "PENDING" : "NOT_SCHEDULED";
}

export function readPipeline(prisma, incidentId) {
  return prisma.$transaction(async (tx) => {
    const incident = await tx.incident.findUnique({
      where: { id: incidentId },
      select: { pipelineEligible: true },
    });
    if (!incident) missing();
    const dispatch = await tx.outbox.findFirst({
      where: { incidentId },
      orderBy: latest,
      select: {
        collectionId: true, status: true, collectionFinalizedAt: true, collectionFailureCode: true,
      },
    });
    const where = dispatch ? { incidentId, collectionId: dispatch.collectionId } : { incidentId };
    const snapshot = await tx.incidentContext.findFirst({
      where,
      orderBy: [{ capturedAt: "desc" }, { id: "desc" }],
      select: { collectionId: true, finalizedAt: true, status: true },
    });
    const collectionId = dispatch?.collectionId ?? snapshot?.collectionId ?? null;
    const stages = {};
    if (incident.pipelineEligible && collectionId) {
      const readStage = (kind, inputId) => tx.incidentPipelineStage.findFirst({
        where: { incidentId, collectionId, kind, ...(inputId && { inputId }) },
        orderBy: latest,
        select: stageFields,
      });
      const analysis = await readStage("ANALYSIS");
      if (analysis) stages.ANALYSIS = analysis;
      if (analysis?.state === "COMPLETED" && analysis.resultId) {
        const rca = await readStage("RCA", analysis.resultId);
        if (rca) stages.RCA = rca;
        if (rca?.state === "COMPLETED" && rca.resultId) {
          const recommendation = await readStage("RECOMMENDATION", rca.resultId);
          if (recommendation) stages.RECOMMENDATION = recommendation;
        }
      }
    }
    return {
      collectionId,
      context: {
        state: collectionState(incident.pipelineEligible, dispatch, snapshot),
        outcome: snapshot?.status ?? null,
        finalizedAt: dispatch?.collectionFinalizedAt ?? snapshot?.finalizedAt ?? null,
      },
      stages,
    };
  }, { isolationLevel: "RepeatableRead" });
}
