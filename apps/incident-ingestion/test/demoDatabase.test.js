import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import pg from "pg";
import { demoData, verifyDemoDatabase } from "../src/demo/database.js";
import { createDemoServer } from "../src/demo/server.js";

const port = process.env.DEMO_TEST_DATABASE_PORT;

test("live local portfolio API reads only the selected synthetic incident and PostgreSQL enforces its grants", {
  skip: port === undefined ? "Set DEMO_TEST_DATABASE_PORT for the disposable PostgreSQL smoke check" : false,
}, async t => {
  assert.match(port, /^[1-9]\d{3,4}$/);
  assert.ok(Number(port) <= 65535);
  const pool = new pg.Pool({
    host: "127.0.0.1", port: Number(port), database: "signal_demo", user: "signal_demo_reader",
    password: "local-demo-reader-placeholder", ssl: false, max: 4, connectionTimeoutMillis: 3000,
  });
  t.after(() => pool.end());
  await verifyDemoDatabase(pool);
  const server = createDemoServer(demoData(pool), "https://signal-portfolio.vercel.app").listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const read = path => fetch(`http://127.0.0.1:${server.address().port}/api/v1/dashboard${path}`);
  const first = "10000000-0000-4000-8000-000000000001";
  const second = "10000000-0000-4000-8000-000000000002";
  const privateId = "10000000-0000-4000-8000-000000000004";

  const overview = await (await read("/overview")).json();
  assert.deepEqual([overview.total, overview.active, overview.criticalActive, overview.resolved], [3, 2, 0, 1]);
  assert.equal(overview.activity.length, 14);
  assert.equal(overview.activity.reduce((count, day) => count + day.started, 0), 3);
  assert.equal(overview.recent.length, 3);
  const list = await (await read("/incidents?status=RESOLVED&sort=severity&limit=1")).json();
  assert.deepEqual(list.items.map(row => row.id), [first]);
  assert.equal((await (await read("/incidents?q=Payment%27s%20%25")).json()).total, 0);
  assert.equal((await (await read("/incidents?q=%25")).json()).total, 0);

  const record = await (await read(`/incidents/${first}`)).json();
  assert.deepEqual(Object.keys(record).sort(), ["alertCount", "id", "resolvedAt", "service", "severity", "startedAt", "status", "title", "updatedAt"]);
  const firstAlerts = await (await read(`/incidents/${first}/alerts`)).json();
  const secondAlerts = await (await read(`/incidents/${second}/alerts`)).json();
  assert.equal(firstAlerts.total, 1);
  assert.equal(secondAlerts.items[0].alertName, "PaymentHighLatency");
  assert.notEqual(firstAlerts.items[0].id, secondAlerts.items[0].id);
  const timeline = await (await read(`/incidents/${first}/timeline?limit=1&page=2`)).json();
  assert.equal(timeline.total, 4);
  assert.equal(timeline.items[0].type, "PLAN");
  const evidence = await (await read(`/incidents/${first}/demo-evidence`)).json();
  assert.deepEqual(Object.keys(evidence).sort(), ["assessment", "collectionStatus", "observations", "recommendations"]);
  assert.deepEqual(evidence.observations.map(row => row.source), ["metrics", "logs", "traces"]);
  assert.equal(evidence.recommendations.length, 2);
  const another = await (await read(`/incidents/${second}/demo-evidence`)).json();
  assert.notEqual(evidence.assessment, another.assessment);
  assert.equal((await read(`/incidents/${privateId}`)).status, 404);
  assert.equal((await read(`/incidents/${privateId}/demo-evidence`)).status, 404);
  assert.deepEqual((await (await read(`/incidents/${privateId}/timeline`)).json()).items, []);

  await assert.rejects(pool.query("SELECT secret FROM public.private_incident_example"), { code: "42501" });
  const reader = await pool.connect();
  try {
    await reader.query("BEGIN READ WRITE");
    await assert.rejects(reader.query("UPDATE signal_demo.incident SET title = title WHERE false"), { code: "42501" });
  } finally {
    await reader.query("ROLLBACK");
    reader.release();
  }
});
