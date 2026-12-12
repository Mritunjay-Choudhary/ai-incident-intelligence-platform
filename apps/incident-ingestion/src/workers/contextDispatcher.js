import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { databasePool, prisma, transactionOptions } from "../config/database.js";
import { enqueueContextCollection } from "../queue/contextQueue.js";

const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;

function safeErrorMessage(error) {
  const message = typeof error?.message === "string" ? error.message : "Queue dispatch failed";
  return message
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, "[redacted-url]")
    .slice(0, 500);
}

function safeErrorValue(value, depth = 0) {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    return value
      .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, "[redacted-url]")
      .slice(0, 500);
  }
  if (depth >= 3) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 10).map((item) => safeErrorValue(item, depth + 1));
  if (typeof value !== "object") return String(value);

  const safe = {};
  for (const [key, nested] of Object.entries(value)) {
    if (/password|secret|token|connection|string|authorization|credential|query|sql|param/i.test(key)) {
      safe[key] = "[redacted]";
    } else {
      safe[key] = safeErrorValue(nested, depth + 1);
    }
  }
  return safe;
}

function errorDetails(error) {
  const details = {};
  for (const key of ["name", "message", "code", "errno", "syscall", "address", "port", "clientVersion", "batchRequestIdx"]) {
    if (error?.[key] !== undefined) details[key] = safeErrorValue(error[key]);
  }
  if (error?.meta !== undefined) details.meta = safeErrorValue(error.meta);
  if (error?.cause !== undefined) details.cause = safeErrorValue(error.cause);
  if (Array.isArray(error?.errors)) details.errors = safeErrorValue(error.errors);
  return details;
}

function aggregateErrorEntries(error, path = "error", entries = [], seen = new Set()) {
  if (!error || typeof error !== "object" || seen.has(error)) return entries;
  seen.add(error);

  if (Array.isArray(error.errors)) {
    error.errors.forEach((entry, index) => {
      const address = typeof entry?.address === "string" ? entry.address : undefined;
      const addressFamily = address ? isIP(address) : 0;
      entries.push({
        path: `${path}.errors[${index}]`,
        name: entry?.name,
        code: entry?.code,
        address,
        family: addressFamily === 4 ? "IPv4" : addressFamily === 6 ? "IPv6" : undefined,
        port: entry?.port,
        syscall: entry?.syscall,
        message: safeErrorMessage(entry),
      });
      aggregateErrorEntries(entry, `${path}.errors[${index}]`, entries, seen);
    });
  }

  if (error.cause && typeof error.cause === "object") {
    aggregateErrorEntries(error.cause, `${path}.cause`, entries, seen);
  }
  return entries;
}

function markOperation(error, operation) {
  if (error && typeof error === "object" && !error.dispatcherOperation) {
    Object.defineProperty(error, "dispatcherOperation", {
      value: operation,
      configurable: true,
    });
  }
  return error;
}

export async function claimPendingOutboxRecords({
  prismaClient = prisma,
  batchSize = DEFAULT_BATCH_SIZE,
  leaseMs = DEFAULT_LEASE_MS,
  now = new Date(),
} = {}) {
  return prismaClient.$transaction(async (transaction) => {
    let records;
    try {
      records = await transaction.$queryRaw`
        SELECT "id", "incidentId", "collectionId"
        FROM "Outbox"
        WHERE "status" = 'PENDING'
          AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= ${now})
        ORDER BY "createdAt" ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      `;
    } catch (error) {
      throw markOperation(error, "outbox.select-pending-skip-locked");
    }

    const claimed = [];
    for (const record of records) {
      const claimToken = randomUUID();
      let result;
      try {
        result = await transaction.outbox.updateMany({
          where: { id: record.id, status: "PENDING" },
          data: {
            claimToken,
            leaseExpiresAt: new Date(now.getTime() + leaseMs),
            lastAttemptAt: now,
            attemptCount: { increment: 1 },
          },
        });
      } catch (error) {
        throw markOperation(error, "outbox.claim-record");
      }
      if (result.count === 1) claimed.push({ ...record, claimToken });
    }

    return claimed;
  }, transactionOptions).catch((error) => {
    throw markOperation(error, "outbox.claim-transaction");
  });
}

export async function dispatchOutboxRecord({
  record,
  prismaClient = prisma,
  queue,
  logger = console,
  now = new Date(),
}) {
  try {
    await enqueueContextCollection(queue, record);
  } catch (error) {
    const lastError = safeErrorMessage(error);
    await prismaClient.outbox.updateMany({
      where: {
        id: record.id,
        status: "PENDING",
        claimToken: record.claimToken,
      },
      data: { claimToken: null, leaseExpiresAt: null, lastError },
    });
    logger.error("Context job dispatch failed; Outbox record remains pending", {
      outboxId: record.id,
      collectionId: record.collectionId,
      operation: error?.dispatcherOperation ?? "bullmq.enqueue",
      error: errorDetails(error),
    });
    return false;
  }

  let updated;
  try {
    updated = await prismaClient.outbox.updateMany({
      where: {
        id: record.id,
        status: "PENDING",
        claimToken: record.claimToken,
      },
      data: {
        status: "DISPATCHED",
        dispatchedAt: now,
        claimToken: null,
        leaseExpiresAt: null,
        lastError: null,
      },
    });
  } catch (error) {
    throw markOperation(error, "outbox.mark-dispatched");
  }

  if (updated.count !== 1) {
    logger.warn("Context job was accepted but its Outbox claim was no longer current", {
      outboxId: record.id,
      collectionId: record.collectionId,
    });
  }
  return updated.count === 1;
}

export async function dispatchPendingOutboxBatch(options = {}) {
  const { prismaClient = prisma, queue, logger = console } = options;
  const records = await claimPendingOutboxRecords(options);
  let dispatched = 0;

  for (const record of records) {
    if (await dispatchOutboxRecord({ ...options, record, prismaClient, queue, logger })) {
      dispatched += 1;
    }
  }

  return { claimed: records.length, dispatched };
}

function waitForNextPoll(signal, intervalMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, intervalMs);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

export async function runOutboxDispatcher({
  queue,
  signal,
  logger = console,
  dispatchBatch = dispatchPendingOutboxBatch,
} = {}) {
  while (!signal?.aborted) {
    try {
      await dispatchBatch({ queue, logger });
    } catch (error) {
      logger.error("Outbox dispatcher iteration failed", {
        operation: error?.dispatcherOperation ?? "outbox.dispatch-batch",
        error: errorDetails(error),
        // JSON string prevents common console loggers from collapsing nested
        // AggregateError entries to opaque `[Object]` values.
        aggregateErrors: JSON.stringify(aggregateErrorEntries(error)),
        databasePool: {
          total: databasePool.totalCount,
          idle: databasePool.idleCount,
          waiting: databasePool.waitingCount,
        },
      });
    }
    if (!signal?.aborted) await waitForNextPoll(signal, DEFAULT_POLL_INTERVAL_MS);
  }
}
