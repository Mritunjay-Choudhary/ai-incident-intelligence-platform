import { isDeepStrictEqual } from "node:util";
import { UnrecoverableError } from "bullmq";
import { Prisma } from "../../dist/generated/prisma/client.js";
import { collectionError, serializeWindow, shouldRetryCollectionError } from "./contextCollector.js";
import { mergeLokiResults } from "./lokiLogsCollector.js";
import { mergePrometheusResults } from "./prometheusMetricsCollector.js";

export const CONTEXT_SOURCES = ["metrics", "logs", "traces"];

export function getSourceResult(snapshot, source) {
  return {
    status: snapshot[`${source}Status`],
    data: snapshot[`${source}Data`],
    error: snapshot[`${source}Error`],
  };
}

export function resultUsesWindow(result, window) {
  const stored = result.data?.window;
  const expected = serializeWindow(window);
  return !stored || (stored.start === expected.start && stored.end === expected.end);
}

function assertIncident(snapshot, incidentId) {
  if (snapshot.incidentId !== incidentId) {
    throw new UnrecoverableError("Collection ID is already associated with a different incident");
  }
  return snapshot;
}

export async function reserveContextSnapshot(prismaClient, { collectionId, incidentId, capturedAt, deriveWindow }) {
  const where = { collectionId };
  const existing = await prismaClient.incidentContext.findUnique({ where });
  if (existing) return assertIncident(existing, incidentId);

  const window = deriveWindow();
  const pending = collectionError("collection_pending", "Source collection has not finished", true);
  await prismaClient.incidentContext.createMany({
    data: [{
      collectionId,
      incidentId,
      capturedAt,
      windowStart: window.start,
      windowEnd: window.end,
      status: "FAILED",
      metricsStatus: "FAILED",
      logsStatus: "FAILED",
      tracesStatus: "FAILED",
      metricsError: pending,
      logsError: pending,
      tracesError: pending,
    }],
    skipDuplicates: true,
  });
  const reserved = await prismaClient.incidentContext.findUniqueOrThrow({ where });
  return assertIncident(reserved, incidentId);
}

function mergeSourceResult(source, previous, incoming) {
  if (!previous.error && (previous.status === "SUCCESS" ||
      (previous.status === "EMPTY" && incoming.status !== "SUCCESS"))) return previous;

  if (previous.data?.queries?.length && incoming.data?.queries?.length) {
    if (source === "metrics") return mergePrometheusResults(previous, incoming);
    if (source === "logs") return mergeLokiResults(previous, incoming);
  }
  if (incoming.status === "FAILED" &&
      (previous.status === "SUCCESS" || (previous.error?.partial && !incoming.error?.partial))) {
    if (incoming.error && !shouldRetryCollectionError(incoming.error) &&
        shouldRetryCollectionError(previous.error)) {
      return { ...previous, error: { ...incoming.error, partial: true } };
    }
    return previous;
  }
  if (previous.status === "SUCCESS" && incoming.status === "EMPTY") {
    return { ...previous, error: { ...previous.error, retryable: false } };
  }
  if (previous.error && !shouldRetryCollectionError(previous.error) &&
      incoming.status === "FAILED" && !incoming.error?.partial) return previous;
  return incoming;
}

function overallContextStatus(results) {
  if (results.some(({ error }) => error?.partial)) return "PARTIAL";
  const failures = results.filter(({ status }) => status === "FAILED").length;
  if (failures === 0) return "COMPLETE";
  return failures === results.length ? "FAILED" : "PARTIAL";
}

function jsonValue(value) {
  return value ?? Prisma.DbNull;
}

export async function persistContextSnapshot(prismaClient, snapshot, incoming, options = {}) {
  return prismaClient.$transaction((tx) => writeContextSnapshot(tx, snapshot, incoming, options), {
    isolationLevel: "ReadCommitted",
  });
}

export async function writeContextSnapshot(transaction, snapshot, incoming, {
  lastAttempt, finalize,
} = {}) {
  if (Object.keys(incoming).length === 0 && !finalize) return snapshot;
  const { collectionId, incidentId } = snapshot;
  const where = { collectionId };
  // Serialize merges for this collection. Backend requests have already finished.
  await transaction.$queryRaw`
    SELECT "id" FROM "IncidentContext" WHERE "collectionId" = ${collectionId}::uuid FOR NO KEY UPDATE
  `;
  const existing = assertIncident(await transaction.incidentContext.findUniqueOrThrow({ where }), incidentId);
  if (existing.finalizedAt) return existing;
  const window = { start: existing.windowStart, end: existing.windowEnd };
  const updates = {};
  const results = CONTEXT_SOURCES.map((source) => {
    const current = getSourceResult(existing, source);
    if (!incoming[source]) return current;
    // Old metrics retries sometimes stored data from a different window. Retain
    // that evidence with its original timestamps when starting a fresh merge.
    const sameWindow = resultUsesWindow(current, window);
    const legacyEvidence = sameWindow ? current.data?.legacyEvidence : current.data;
    let merged = sameWindow ? mergeSourceResult(source, current, incoming[source]) : incoming[source];
    if (legacyEvidence && merged !== current) {
      merged = { ...merged, data: { ...merged.data, legacyEvidence } };
    }
    if (!isDeepStrictEqual(merged, current)) {
      updates[`${source}Status`] = merged.status;
      updates[`${source}Data`] = jsonValue(merged.data);
      updates[`${source}Error`] = jsonValue(merged.error);
    }
    return merged;
  });
  const persisted = Object.keys(updates).length === 0 ? existing : await transaction.incidentContext.update({
    where,
    data: { ...updates, status: overallContextStatus(results) },
  });
  if (finalize && (lastAttempt || !results.some(({ error }) => shouldRetryCollectionError(error)))) {
    return finalize(transaction, persisted);
  }
  return persisted;
}
