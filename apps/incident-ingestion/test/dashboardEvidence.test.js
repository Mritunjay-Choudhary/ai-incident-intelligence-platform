import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { remediationFixture } from "../fixtures/remediation.js";
import { registerEvidence } from "../src/dashboard/evidence.js";
import { dashboardError } from "../src/dashboard/shared.js";

async function setup(t, scenario = "http-errors") {
  const { snapshot, rca } = remediationFixture(scenario);
  const { incidentId, collectionId } = snapshot;
  const analysis = rca.evidenceAnalysis;
  const calls = [];
  const versions = (rows, path) => ({
    findFirst({ where }) {
      calls.push(where);
      if (path(where).incidentId !== incidentId) return null;
      return rows.find((row) => row.id === where.id);
    },
    findMany(args) {
      calls.push(args);
      return rows.slice(args.skip, args.skip + args.take);
    },
    count: () => rows.length,
  });
  const app = express();
  registerEvidence(app, {
    $transaction: (reads) => Promise.all(reads),
    incidentContext: {
      findFirst({ where, select }) {
        calls.push(select);
        if (where.incidentId === incidentId && where.collectionId === collectionId) return snapshot;
      },
    },
    incidentEvidenceAnalysis: versions([analysis], (where) => where.context),
    incidentRootCauseAnalysis: versions([
      rca, { ...rca, id: "aaaa1111-1111-4111-8111-111111111111", promptVersion: "1.0.0" },
    ], (where) => where.evidenceAnalysis.context),
  });
  app.use(dashboardError);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  async function get(path, expected = 200, incident = incidentId) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/incidents/${incident}/${path}`);
    const data = await res.json();
    assert.equal(res.status, expected, JSON.stringify(data));
    return data;
  }
  return { get, snapshot, rca, analysis, calls, context: "contexts/" + collectionId, report: "reports/" + rca.id };
}

test("metrics keep normalized timestamps, units, missing points and failed query rows without backend labels", async (t) => {
  const { get, context, snapshot, calls } = await setup(t, "latency");
  const [query] = snapshot.metricsData.queries;
  const [series] = query.series;
  series.labels.instance = "canary";
  series.samples[1] = { timestamp: series.samples[1].timestamp, value: null, sampleStatus: "UNDEFINED" };
  snapshot.metricsData.queries.push({ name: "requests_in_progress", error: { message: "canary" } });
  const page = await get(context + "/metrics");
  assert.deepEqual(calls[0], { metricsStatus: true, metricsData: true, metricsError: true });
  assert.equal(page.status, "PARTIAL");
  assert.equal(page.items[0].unit, "seconds");
  assert.deepEqual(page.items[0].samples, series.samples.map(({ timestamp, value }) => ({ timestamp, value })));
  assert.equal(page.items[1].status, "FAILED");
  assert.doesNotMatch(JSON.stringify(page), /canary/);
  series.samples = Array(257).fill(series.samples[0]);
  const chunk = await get(context + "/metrics?page=2&limit=1");
  assert.equal(chunk.items[0].samples.length, 1);
  assert.equal(chunk.items[0].part, 2);
});

test("logs filter after safe projection and page over matching rows only", async (t) => {
  const { get, context, snapshot, calls } = await setup(t);
  const [entry] = snapshot.logsData.entries;
  snapshot.logsData.entries.push({ ...entry, severity: "INFO" }, {
    ...entry, message: "canary", labels: { container: "canary" }, requestId: "canary",
  });
  const path = context + "/logs";
  const data = await get(path + "?level=ERROR&q=post&page=2&limit=1");
  assert.equal(data.total, 2);
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].timestamp, "2026-12-16T00:00:00.000000000Z");
  assert.doesNotMatch(JSON.stringify(data), /canary/);
  assert.equal((await get(path + "?q=canary")).total, 0);
  for (const query of ["?level=invalid", "?q=a&q=b", "?q=" + "x".repeat(81), "?limit=51", "?skip=1"]) {
    await get(path + query, 400);
  }
  assert.equal(calls.length, 2);
  await get(path, 404, "another-incident");
});

test("trace projections preserve span identity, parent and duration without raw tags", async (t) => {
  const { get, context, snapshot } = await setup(t, "latency");
  const [trace] = snapshot.tracesData.traces;
  const [parent] = trace.spans;
  trace.spans.push({
    ...parent, spanId: "c".repeat(16), parentSpanId: parent.spanId, parentTraceId: trace.traceId,
    attributes: { secret: "canary" }, operation: "GET /canary",
  });
  const data = await get(context + "/traces");
  const [root, child] = data.items[0].spans;
  assert.equal(root.startedAt, "2026-12-16T00:00:00.000000000Z");
  assert.equal(root.durationMicroseconds, 1_800_000);
  assert.equal(child.parentSpanId, root.spanId);
  assert.doesNotMatch(JSON.stringify(data), /canary/);
});

test("source availability distinguishes pending, failed and empty snapshots", async (t) => {
  const { get, context, snapshot } = await setup(t, "missing");
  assert.equal((await get(context + "/logs")).status, "FAILED");
  snapshot.logsError = { code: "collection_pending" };
  assert.equal((await get(context + "/logs")).status, "MISSING");
  snapshot.logsError = null;
  snapshot.logsStatus = "EMPTY";
  assert.equal((await get(context + "/logs")).status, "EMPTY");
  snapshot.logsStatus = "SUCCESS";
  snapshot.logsData = { legacyEvidence: {} };
  assert.equal((await get(context + "/logs")).status, "MISSING");
});

test("historical version pages are metadata only, sorted with an ID tiebreaker", async (t) => {
  const { get, report, rca, calls, snapshot, analysis } = await setup(t);
  const historical = await get("reports?limit=1&page=2");
  assert.deepEqual(calls[0].orderBy, [{ createdAt: "desc" }, { id: "desc" }]);
  assert.deepEqual(calls[0].where, { evidenceAnalysis: { context: { incidentId: snapshot.incidentId } } });
  assert.equal(historical.items[0].promptVersion, "1.0.0");
  assert.equal(historical.items[0].result, undefined);
  assert.equal((await get("reports/" + historical.items[0].id)).promptVersion, "1.0.0");
  assert.equal((await get("analyses")).items[0].result, undefined);
  assert.equal((await get("analyses/" + analysis.id)).findings[0].code, "error_rate_increase");
  const detail = await get(report);
  assert.equal(detail.result.assessment, "SUPPORTED");
  assert.deepEqual(detail.result.symptoms[0].evidenceIds, rca.result.symptoms[0].evidenceIds);
  assert.equal(detail.evidenceMap, undefined);
  assert.equal(detail.stale, false);
  await get(report, 404, "another-incident");
  rca.state = "FAILED";
  assert.equal((await get(report)).result, null);
});

test("citations use original source hashes and validated pointers, rejecting changed or substituted evidence", async (t) => {
  const { get, report, snapshot, rca } = await setup(t);
  const path = report + "/citations/";
  const metrics = await get(path + "E1");
  assert.equal(metrics.status, "RESOLVED");
  assert.match(metrics.observations[1].summary, /3 errors_per_second at 2026-12-16T00:00:00.000Z/);
  assert.match((await get(path + "E2")).observations[0].summary, /Request failed POST/);
  snapshot.logsData.entries[0].message = "Request completed";
  assert.equal((await get(report)).stale, true);
  assert.deepEqual(await get(path + "E2"), { id: "E2", status: "STALE", observations: [] });
  assert.equal((await get(path + "E1")).status, "RESOLVED");
  rca.evidenceMap.E1.refs = ["/logsData/entries/0"];
  assert.equal((await get(path + "E1")).status, "MISSING");
  assert.equal((await get(path + "E99")).status, "MISSING");
  await get(path + "invalid", 400);
});
