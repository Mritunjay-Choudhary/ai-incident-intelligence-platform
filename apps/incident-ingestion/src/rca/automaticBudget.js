const dayMs = 24 * 60 * 60 * 1000;
const capacityPollMs = 5000;

export async function databaseNow(client) {
  const [{ now }] = await client.$queryRaw`SELECT clock_timestamp() AS now`;
  return now;
}

export function lockRcaRequest(tx, requestHash) {
  return tx.$queryRaw`
    SELECT "id" FROM "IncidentRootCauseAnalysis"
    WHERE "requestHash" = ${requestHash}
    FOR UPDATE
  `;
}

export async function startAutomaticRca(prisma, where, dispatchMs, attempts, limits) {
  const { dailyRequestLimit, concurrency } = limits;
  return prisma.$transaction(async (tx) => {
    // Serialize automatic admissions across workers and UTC budget windows.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(2201, 1)::text AS lock`;
    const table = tx.incidentRootCauseAnalysis;
    const ownsStage = !limits.ownsStage || await limits.ownsStage(tx);
    await lockRcaRequest(tx, where.requestHash);
    if (!ownsStage || (limits.ownsStage && !await limits.ownsStage(tx))) {
      await table.updateMany({
        where, data: { claimToken: null, leaseExpiresAt: null },
      });
      return { started: false };
    }
    if (limits.selection && !await limits.validateAdmission(tx)) {
      const rejected = await table.updateMany({
        where, data: { state: "FAILED", failureCode: "memory_ineligible", claimToken: null, leaseExpiresAt: null },
      });
      return rejected.count ? { deferred: { state: "RETRY_FRESH" } } : { started: false };
    }
    const now = await databaseNow(tx);
    const day = new Date(Math.floor(now.getTime() / dayMs) * dayMs);
    const active = await table.count({
      where: { automatic: true, state: "IN_FLIGHT", leaseExpiresAt: { gt: now } },
    });
    const budget = await tx.rcaRequestBudget.findUnique({ where: { day } });
    const overBudget = (budget?.used ?? 0) + attempts > dailyRequestLimit;
    if (overBudget || active >= concurrency) {
      const released = await table.updateMany({
        where: { ...where, leaseExpiresAt: { gt: now } },
        data: { claimToken: null, leaseExpiresAt: null },
      });
      if (!released.count) return { started: false };
      return {
        started: false,
        deferred: {
          state: "QUOTA_DEFERRED",
          failureCode: overBudget ? "quota" : "capacity",
          retryAt: new Date(overBudget ? day.getTime() + dayMs : now.getTime() + capacityPollMs),
        },
      };
    }

    const leaseExpiresAt = new Date(now.getTime() + dispatchMs);
    const started = await table.updateMany({
      where: { ...where, leaseExpiresAt: { gt: now } },
      data: { state: "IN_FLIGHT", automatic: true, leaseExpiresAt },
    });
    if (!started.count) return { started: false };
    if (limits.bindDispatch) await limits.bindDispatch(tx, where.requestHash);
    // Reserve the maximum HTTP attempt count before calling the provider. A
    // crash or ambiguous provider outcome never refunds request capacity.
    await tx.rcaRequestBudget.upsert({
      where: { day },
      create: { day, used: attempts },
      update: { used: { increment: attempts } },
    });
    return { started: true };
  }, { isolationLevel: "ReadCommitted" });
}
