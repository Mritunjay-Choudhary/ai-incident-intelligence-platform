import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "../dist/generated/prisma/client.js";
import { recommendRemediation } from "../src/remediation/persistence.js";
import { remediationFixture } from "./remediation.js";

// Always create a new in-memory database. No environment or external URLs.
export async function dashboardFixture({ freshPlan = false } = {}) {
  const db = await PGlite.create({ extensions: { vector } });
  const migrations = new URL("../prisma/migrations/", import.meta.url);
  const dirs = await readdir(migrations, { withFileTypes: true });
  for (const name of dirs.filter(d => d.isDirectory()).map(d => d.name).sort()) {
    await db.exec(await readFile(new URL(name + "/migration.sql", migrations), "utf8"));
  }
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 1 });
  await socket.start();
  const pool = new pg.Pool({ connectionString: "postgresql://postgres@" + socket.getServerConn() + "/postgres", max: 1 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  async function close() {
    await prisma.$disconnect();
    await pool.end();
    await socket.stop();
    await db.close();
  }
  try {
    return { prisma, close, ...await seed(prisma, freshPlan) };
  } catch (error) {
    await close();
    throw error;
  }
}

async function seed(prisma, freshPlan) {
  const { rca, now } = remediationFixture("http-errors");
  const { evidenceAnalysis, ...report } = rca;
  const { context, ...analysis } = evidenceAnalysis;
  const { incident, ...collection } = context;
  const incidentId = incident.id;
  const marker = "PRIVATE_CANARY";
  await prisma.incident.create({ data: { ...incident, title: "Elevated payment error rate", groupKey: marker } });
  await prisma.alert.create({ data: {
    fingerprint: marker, alertName: "PaymentErrorRateHigh", currentStatus: "FIRING",
    startsAt: incident.startedAt, labels: { private: marker }, annotations: { token: marker },
    incidents: { create: { incidentId } },
    events: { create: { status: "FIRING", receivedAt: incident.startedAt, payload: { secret: marker } } },
  } });
  await prisma.incidentContext.create({ data: collection });
  await prisma.incidentEvidenceAnalysis.create({ data: analysis });
  await prisma.incidentRootCauseAnalysis.create({ data: {
    ...report, provider: "fixture", model: marker, configuration: { credential: marker },
  } });
  const plan = await recommendRemediation(prisma, report.id, {}, () => now);
  if (freshPlan) return { incidentId, plan, now };
  await recommendRemediation(prisma, report.id, { maxRecommendations: 6 }, () => now);
  const executionId = "a".repeat(64);
  await prisma.incidentRemediationExecution.create({ data: {
    id: executionId, planId: plan.id, planInputHash: plan.inputHash,
    action: "PROPOSE_DISABLE_SIMULATED_ERROR", target: "payment-service", profile: "local",
    faultRevision: randomUUID(), simulatorInstance: randomUUID(), policyVersion: plan.policyVersion,
    policy: { private: marker }, approvalDigest: "b".repeat(64), requestedBy: marker,
    requestedAt: new Date(now), expiresAt: new Date(now + 60_000),
    events: { create: { type: "REQUESTED", operator: marker, at: new Date(now), details: { private: marker } } },
  } });
  await prisma.incident.createMany({ data: [
    { title: "Payment latency above threshold", severity: "CRITICAL", status: "OPEN" },
    { title: "Authorization: Bearer " + marker, severity: "MEDIUM", status: "RESOLVED", resolvedAt: new Date(now) },
  ].map(row => ({ ...row, startedAt: incident.startedAt, service: incident.service })) });
  return { incidentId, collectionId: collection.collectionId, analysisId: analysis.id, reportId: report.id, executionId, now };
}
