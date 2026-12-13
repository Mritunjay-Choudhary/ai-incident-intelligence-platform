function hasUsableMetrics(data) {
  return (data?.queries ?? []).some((query) =>
    !query.error && (query.series ?? []).some((series) => series.samples?.length > 0)
  );
}

function mergeMetricsData(previous, incoming) {
  if (!previous) return incoming;
  const oldQueries = new Map((previous.queries ?? []).map((query) => [query.name, query]));
  const merged = (incoming?.queries ?? []).map((query) => {
    const old = oldQueries.get(query.name);
    oldQueries.delete(query.name);
    return query.error && old && !old.error ? old : query;
  });
  merged.push(...oldQueries.values());
  return { ...incoming, queries: merged };
}

function contextStatus(metricsStatus, metricsError, logsStatus, tracesStatus) {
  if (metricsError?.partial) return "PARTIAL";
  const statuses = [metricsStatus, logsStatus, tracesStatus];
  const failures = statuses.filter((status) => status === "FAILED").length;
  const successes = statuses.filter((status) => status !== "FAILED").length;
  if (failures === 0 && !metricsError) return "COMPLETE";
  if (successes === 0) return "FAILED";
  return "PARTIAL";
}

function sourceStatusForRetry(existingStatus, incomingStatus, existingData, incomingData) {
  if (incomingStatus === "FAILED" && existingStatus !== "FAILED") return existingStatus;
  if (existingStatus === "SUCCESS" && incomingStatus === "EMPTY") return existingStatus;
  if (existingStatus === "FAILED" && incomingStatus === "FAILED" && hasUsableMetrics(existingData)) return existingStatus;
  return incomingStatus;
}

export async function persistContextSnapshot(prismaClient, snapshot) {
  return prismaClient.$transaction(async (transaction) => {
    await transaction.incidentContext.createMany({
      data: [snapshot],
      skipDuplicates: true,
    });

    const existing = await transaction.incidentContext.findUnique({
      where: { collectionId: snapshot.collectionId },
    });
    if (!existing) throw new Error("Incident context snapshot could not be loaded after insert");
    if (existing.incidentId !== snapshot.incidentId) {
      throw new Error("Collection ID is already associated with a different incident");
    }

    const metricsStatus = sourceStatusForRetry(
      existing.metricsStatus,
      snapshot.metricsStatus,
      existing.metricsData,
      snapshot.metricsData
    );
    const keepExistingMetrics = metricsStatus === existing.metricsStatus &&
      snapshot.metricsStatus === "FAILED" && existing.metricsStatus !== "FAILED";
    const metricsData = keepExistingMetrics
      ? existing.metricsData
      : mergeMetricsData(existing.metricsData, snapshot.metricsData);
    const metricsError = keepExistingMetrics ? existing.metricsError : snapshot.metricsError;
    const merged = {
      metricsStatus,
      metricsData,
      metricsError,
      status: contextStatus(metricsStatus, metricsError, existing.logsStatus, existing.tracesStatus),
    };

    if (existing.metricsStatus === merged.metricsStatus &&
        JSON.stringify(existing.metricsData) === JSON.stringify(merged.metricsData) &&
        JSON.stringify(existing.metricsError) === JSON.stringify(merged.metricsError) &&
        existing.status === merged.status) {
      return existing;
    }

    return transaction.incidentContext.update({
      where: { collectionId: snapshot.collectionId },
      data: merged,
    });
  });
}

export function overallContextStatus({ metricsStatus, metricsError, logsStatus, tracesStatus }) {
  return contextStatus(metricsStatus, metricsError, logsStatus, tracesStatus);
}
