import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, describe, test } from "node:test";
import express from "express";
import { dashboardFixture } from "../fixtures/dashboard.js";
import { dashboardRouter } from "../src/dashboard/router.js";

const token = "t".repeat(40);
const authorization = "Bearer " + token;

describe("dashboard HTTP with disposable embedded PostgreSQL", () => {
  let data, server, base, incident;
  before(async () => {
    data = await dashboardFixture();
    incident = "/incidents/" + data.incidentId;
    const app = express();
    app.use("/disabled", dashboardRouter(data.prisma, { token: "" }));
    app.use("/failure", dashboardRouter({
      incident: { findUnique() { throw new Error("PRIVATE_CANARY"); } },
    }, { token }));
    app.use("/api/v1/dashboard", dashboardRouter(data.prisma, { token, clock: () => data.now }));
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + server.address().port;
  });
  after(async () => {
    server?.close();
    await data?.close();
  });

  async function get(path, status = 200, options = {}, prefix = "/api/v1/dashboard") {
    const res = await fetch(base + prefix + path, { headers: { authorization }, ...options });
    assert.equal(res.status, status, path);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.text();
    assert.doesNotMatch(body, /PRIVATE_CANARY|approvalDigest|inputHash|groupKey|claimToken|metricsData":|aiContext|simulatorInstance/);
    return JSON.parse(body);
  }

  test("fails closed, disallows writes and sanitizes errors", async () => {
    await get("/overview", 403, {}, "/disabled");
    await get("/overview", 403, { headers: {} });
    await get("/overview", 403, { headers: { authorization: "Bearer " + "x".repeat(40) } });
    await get("/executions", 405, { method: "POST" });
    await get("/approve", 404);
    await get("/incidents/bad", 400);
    await get("/incidents/" + data.reportId, 404);
    assert.deepEqual(await get(incident, 500, {}, "/failure"), { error: "Dashboard data unavailable" });
  });

  test("overview aggregates UTC days and excludes confidential fields", async () => {
    const result = await get("/overview");
    assert.deepEqual([result.total, result.active, result.criticalActive, result.resolved], [3, 2, 1, 1]);
    assert.equal(result.activity.length, 14);
    assert.deepEqual(result.activity.at(-1), { date: "2026-12-16", started: 3, resolved: 1 });
    assert.equal(result.recent.find(row => row.status === "RESOLVED").title, "[redacted]");
  });

  test("memory reads require authorization, reject writes and bound query inputs", async () => {
    for (const path of ["/memory", incident + "/memory"]) {
      await get(path, 403, { headers: {} });
      await get(path, 405, { method: "POST" });
    }
    await get("/incidents/bad/memory", 400);
    await get("/incidents/" + randomUUID() + "/memory", 404);
    await get(incident + "/memory?q=x", 400);
    for (const arg of ["limit=51", "page=0", "q=x&q=y", "q=%00", "q=" + "x".repeat(101), "unknown=x"]) {
      await get("/memory?" + arg, 400);
    }
    assert.deepEqual(await get("/memory?q=%25"), {
      items: [], total: 0, page: 1, limit: 20,
      stats: { active: 0, invalidated: 0, exact: 0, similar: 0, none: 0, avoided: 0 },
    });
    assert.deepEqual(await get(incident + "/memory"), { searches: [] });
  });

  test("bounded pagination, tie breaks, literal search, filters and enum ordering", async () => {
    for (const arg of ["limit=51", "page=0", "page=1.5", "status=invalid", "order=random", "sort=title",
      "severity=HIGH&severity=LOW", "q=%00", "extra=x"]) await get("/incidents?" + arg, 400);
    const ids = (await get("/incidents")).items.map(row => row.id);
    assert.deepEqual(ids, [...ids].sort().reverse());
    assert.equal((await get("/incidents?page=2&limit=1")).items[0].id, ids[1]);
    assert.equal((await get("/incidents?q=%25")).total, 0);
    assert.equal((await get("/incidents?sort=severity&order=desc")).items[0].severity, "CRITICAL");
    const result = await get("/incidents?severity=HIGH&status=FIRING&service=payment-service&q=ELEVATED");
    assert.equal(result.total, 1);
    assert.deepEqual(result.items[0], await get(incident));
    assert.equal(result.items[0].alertCount, 1);
    assert.equal((await get(incident + "/alerts")).items[0].alertName, "PaymentErrorRateHigh");
  });

  test("real Prisma snapshot, analysis, report and citation projections", async () => {
    const { collectionId, reportId, analysisId } = data;
    assert.equal((await get(incident + "/contexts")).items[0].collectionId, collectionId);
    const metrics = await get(incident + "/contexts/" + collectionId + "/metrics");
    assert.deepEqual(metrics.items[0].samples.map(s => s.value), [0, 0, 3, 2]);
    assert.equal((await get(incident + "/analyses")).items[0].id, analysisId);
    assert.equal((await get(incident + "/analyses/" + analysisId)).stale, false);
    assert.equal((await get(incident + "/reports")).items[0].id, reportId);
    const path = incident + "/reports/" + reportId;
    const report = await get(path);
    assert.equal(report.stale, false);
    const citation = report.result.symptoms[0].evidenceIds[0];
    assert.equal((await get(path + "/citations/" + citation)).status, "RESOLVED");
    await get("/incidents/" + reportId + "/contexts/" + collectionId + "/logs", 404);
  });

  test("retains both plan versions and a scoped execution and audit trail", async () => {
    const { incidentId, executionId } = data;
    const plans = await get("/plans?incidentId=" + incidentId);
    assert.equal(plans.total, 2);
    assert.notEqual(plans.items[0].id, plans.items[1].id);
    assert.ok(plans.items[0].recommendations.length);
    assert.equal((await get("/executions?incidentId=" + incidentId)).items[0].state, "REQUESTED");
    const audit = await get("/audit?executionId=" + executionId + "&incidentId=" + incidentId);
    assert.equal(audit.items[0].id, "1");
    assert.equal((await get("/audit?incidentId=" + data.reportId)).total, 0);
    await get("/audit?executionId=invalid", 400);
    const timeline = await get(incident + "/timeline");
    assert.equal(timeline.total, 8);
    assert.ok(timeline.items.some(row => row.type === "EXECUTION"));
    assert.deepEqual(await get(incident + "/timeline?page=4&limit=3"),
      { page: 4, limit: 3, total: 8, items: [] });
  });

  test("a collection retry makes only affected citations stale without rewriting history", async () => {
    const path = incident + "/reports/" + data.reportId;
    const report = await get(path);
    await data.prisma.incidentContext.update({
      where: { collectionId: data.collectionId },
      data: { logsData: { entries: [] }, logsStatus: "EMPTY" },
    });
    assert.deepEqual(await get(path), { ...report, stale: true });
    assert.equal((await get(path + "/citations/E1")).status, "RESOLVED");
    assert.deepEqual(await get(path + "/citations/E2"), { id: "E2", status: "STALE", observations: [] });
    assert.equal((await get("/plans")).total, 2);
    assert.equal((await get("/audit")).total, 1);
  });

  test("pipeline status does not infer automation from historical reports or recommendations", async () => {
    const { collectionId, reportId } = data;
    await get(incident + "/pipeline", 403, { headers: {} });
    await get(incident + "/pipeline?extra=x", 400);
    await get("/incidents/" + reportId + "/pipeline", 404);
    const pipeline = await get(incident + "/pipeline");
    assert.equal(pipeline.collectionId, collectionId);
    assert.equal(pipeline.context.state, "RECORDED");
    assert.equal(pipeline.context.finalizedAt, null);
    assert.deepEqual(pipeline.stages, {});
  });

  test("pipeline shows persisted dispatch, finalization and the current stage chain", async () => {
    const { prisma, incidentId } = data;
    const collectionId = randomUUID();
    const where = { collectionId };
    const endpoint = incident + "/pipeline";
    const now = new Date();
    await prisma.incident.update({ where: { id: incidentId }, data: { pipelineEligible: true } });
    await prisma.outbox.create({ data: { incidentId, collectionId } });
    assert.equal((await get(endpoint)).context.state, "PENDING");
    await prisma.outbox.update({ where, data: { collectionFailureCode: "context_dispatch_exhausted" } });
    const failedDispatch = (await get(endpoint)).context;
    assert.equal(failedDispatch.state, "FAILED");
    assert.equal(failedDispatch.failureCode, "context_dispatch_exhausted");
    assert.equal(failedDispatch.finalizedAt, null);
    await prisma.outbox.update({ where, data: { status: "DISPATCHED", collectionFailureCode: null } });
    assert.equal((await get(endpoint)).context.state, "QUEUED");
    const snapshot = await prisma.incidentContext.create({
      data: {
        incidentId, collectionId, windowStart: now, windowEnd: now, status: "PARTIAL",
        metricsStatus: "SUCCESS", logsStatus: "FAILED", tracesStatus: "FAILED",
      },
    });
    const retryAt = new Date(now.getTime() + 60_000);
    assert.equal((await get(endpoint)).context.state, "QUEUED");
    await prisma.outbox.update({
      where, data: { collectionAttempts: 1, collectionClaimToken: randomUUID(), collectionLeaseExpiresAt: retryAt },
    });
    assert.equal((await get(endpoint)).context.state, "PROCESSING");
    await prisma.outbox.update({ where, data: { collectionLeaseExpiresAt: new Date(0), lastError: "canary" } });
    const pendingRecovery = (await get(endpoint)).context;
    assert.equal(pendingRecovery.state, "RETRYING");
    assert.equal(pendingRecovery.attempts, 1);
    assert.doesNotMatch(JSON.stringify(pendingRecovery), /canary|claimToken/i);
    const base = { incidentId, collectionId, version: "1".repeat(64) };
    await prisma.$transaction([
      prisma.outbox.update({ where, data: { collectionFinalizedAt: now } }),
      prisma.incidentContext.update({ where, data: { finalizedAt: now } }),
      prisma.incidentPipelineStage.createMany({ data: [
        { ...base, id: "a".repeat(64), kind: "ANALYSIS", state: "COMPLETED", inputId: snapshot.id, resultId: data.analysisId },
        { ...base, id: "b".repeat(64), kind: "RCA", state: "QUOTA_DEFERRED", inputId: data.analysisId, availableAt: retryAt },
        { ...base, id: "c".repeat(64), kind: "RECOMMENDATION", state: "COMPLETED", inputId: data.reportId, resultId: randomUUID() },
      ] }),
    ]);
    const pipeline = await get(endpoint);
    assert.deepEqual(pipeline.context, { state: "COMPLETED", outcome: "PARTIAL", finalizedAt: now.toISOString(), attempts: 1 });
    assert.equal(pipeline.stages.ANALYSIS.state, "COMPLETED");
    assert.deepEqual(pipeline.stages.RCA, { state: "QUOTA_DEFERRED", resultId: null, availableAt: retryAt.toISOString() });
    assert.equal(pipeline.stages.RECOMMENDATION, undefined);
    await prisma.incidentPipelineStage.update({
      where: { id: "b".repeat(64) }, data: { state: "PENDING", attempts: 2, failureCode: "stage_retryable_failure" },
    });
    const retrying = (await get(endpoint)).stages.RCA;
    assert.equal(retrying.state, "RETRYING");
    assert.equal(retrying.failureCode, "stage_retryable_failure");
    assert.equal(retrying.attempts, 2);
    assert.equal(retrying.availableAt, retryAt.toISOString());
    await prisma.incidentPipelineStage.update({
      where: { id: "b".repeat(64) },
      data: { state: "PROCESSING", claimToken: randomUUID(), availableAt: now, failureCode: null },
    });
    const abandoned = (await get(endpoint)).stages.RCA;
    assert.equal(abandoned.state, "RETRYING");
    assert.equal(abandoned.failureCode, "stage_claim_abandoned");
    assert.equal(abandoned.claimToken, undefined);
    await prisma.incidentPipelineStage.update({
      where: { id: "b".repeat(64) },
      data: { state: "UNCERTAIN", claimToken: null, availableAt: null, failureCode: "canary_secret" },
    });
    const uncertain = (await get(endpoint)).stages.RCA;
    assert.equal(uncertain.state, "UNCERTAIN");
    assert.doesNotMatch(JSON.stringify(uncertain), /canary|failureMessage/);
  });
});
