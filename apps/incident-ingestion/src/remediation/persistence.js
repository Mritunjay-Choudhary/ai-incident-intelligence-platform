import { isUuid } from "../analysis/process.js";
import { buildRemediationPlan } from "./engine.js";

export async function recommendRemediation(prisma, rcaId, overrides, clock = Date.now) {
  if (!isUuid(rcaId)) throw new TypeError("Expected an RCA UUID");
  const { rca, latestFiringAlertAt } = await prisma.$transaction(async (tx) => {
    const rca = await tx.incidentRootCauseAnalysis.findUniqueOrThrow({
      where: { id: rcaId },
      select: {
        id: true, evidenceAnalysisId: true, requestHash: true, state: true,
        inputVersion: true, promptVersion: true, schemaVersion: true, budget: true, result: true, evidenceMap: true,
        evidenceAnalysis: { include: { context: { include: { incident: { select: {
          id: true, service: true, startedAt: true, resolvedAt: true, severity: true, status: true,
        } } } } } },
      },
    });
    const { incident } = rca.evidenceAnalysis.context;
    const firing = incident.status === "FIRING" ? await tx.alert.findFirst({
      where: { currentStatus: "FIRING", incidents: { some: { incidentId: incident.id } } },
      orderBy: { startsAt: "desc" },
      select: { startsAt: true },
    }) : null;
    return { rca, latestFiringAlertAt: firing?.startsAt ?? null };
  }, { isolationLevel: "RepeatableRead" });

  const plan = buildRemediationPlan(rca, latestFiringAlertAt, clock(), overrides);
  const table = prisma.incidentRemediationPlan;
  await table.createMany({ data: [plan], skipDuplicates: true });
  return table.findUniqueOrThrow({ where: { inputHash: plan.inputHash } });
}
