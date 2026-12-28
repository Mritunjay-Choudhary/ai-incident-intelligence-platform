import { isUuid } from "../analysis/process.js";
import { buildRemediationPlan } from "./engine.js";
import { validAssessmentSource } from "../rca/memory.js";

export async function recommendRemediation(prisma, rcaId, overrides, clock = Date.now, transaction) {
  if (!isUuid(rcaId)) throw new TypeError("Expected an RCA UUID");
  const load = async (tx) => {
    const rca = await tx.incidentRootCauseAnalysis.findUniqueOrThrow({
      where: { id: rcaId },
      select: {
        id: true, evidenceAnalysisId: true, requestHash: true, state: true,
        assessmentMode: true, memorySearchId: true, memoryId: true, memoryHash: true, provider: true, attempts: true,
        inputVersion: true, promptVersion: true, schemaVersion: true, budget: true, result: true, evidenceMap: true,
        evidenceAnalysis: { include: { context: { include: { incident: { select: {
          id: true, service: true, startedAt: true, resolvedAt: true, severity: true, status: true,
        } } } } } },
      },
    });
    if (!await validAssessmentSource(tx, rca, clock())) throw new TypeError("Ineligible assessment source");
    const { incident } = rca.evidenceAnalysis.context;
    const firing = incident.status === "FIRING" ? await tx.alert.findFirst({
      where: { currentStatus: "FIRING", incidents: { some: { incidentId: incident.id } } },
      orderBy: { startsAt: "desc" },
      select: { startsAt: true },
    }) : null;
    return { rca, latestFiringAlertAt: firing?.startsAt ?? null };
  };
  const { rca, latestFiringAlertAt } = transaction ? await load(transaction) :
    await prisma.$transaction(load, { isolationLevel: "RepeatableRead" });

  const plan = buildRemediationPlan(rca, latestFiringAlertAt, clock(), overrides);
  const table = (transaction ?? prisma).incidentRemediationPlan;
  await table.createMany({ data: [plan], skipDuplicates: true });
  return table.findUniqueOrThrow({ where: { inputHash: plan.inputHash } });
}
