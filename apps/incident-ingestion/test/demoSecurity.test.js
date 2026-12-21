import assert from "node:assert/strict";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { demoConfiguration } from "../src/demo/config.js";
import { createDemoServer } from "../src/demo/server.js";

const origin = "https://signal-portfolio.vercel.app";
const config = {
  NODE_ENV: "production", DEMO_ALLOWED_ORIGIN: origin,
  DEMO_DATABASE_URL: "postgresql://signal_demo_reader:placeholder@ep-synthetic.us-east-2.aws.neon.tech/signal_demo?sslmode=require",
};
const base = "/api/v1/dashboard";
const incident = "10000000-0000-4000-8000-000000000001";

async function listen(t, data, limits) {
  const server = createDemoServer(data, origin, limits).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return (path, init) => fetch(`http://127.0.0.1:${server.address().port}${path}`, init);
}

test("demo settings pin HTTPS, a dedicated role and database, and verified PostgreSQL TLS", () => {
  const validated = demoConfiguration(config);
  assert.equal(validated.origin, origin);
  assert.equal(validated.database.user, "signal_demo_reader");
  assert.equal(validated.database.database, "signal_demo");
  assert.equal(validated.database.ssl.rejectUnauthorized, true);
  for (const override of [
    { NODE_ENV: "development" }, { DEMO_ALLOWED_ORIGIN: undefined }, { DEMO_ALLOWED_ORIGIN: "*" },
    { DEMO_ALLOWED_ORIGIN: "http://signal-portfolio.vercel.app" },
    { DEMO_ALLOWED_ORIGIN: "https://signal-portfolio.vercel.app/preview" },
    { DEMO_ALLOWED_ORIGIN: "https://visitor@signal-portfolio.vercel.app" },
    { DEMO_DATABASE_URL: undefined }, { DEMO_DATABASE_URL: config.DEMO_DATABASE_URL.replace("signal_demo_reader", "owner") },
    { DEMO_DATABASE_URL: config.DEMO_DATABASE_URL.replace("/signal_demo?", "/neondb?") },
    { DEMO_DATABASE_URL: config.DEMO_DATABASE_URL.replace("sslmode=require", "sslmode=disable") },
    { DEMO_DATABASE_URL: config.DEMO_DATABASE_URL + "&options=other" },
    { DEMO_DATABASE_URL: config.DEMO_DATABASE_URL + "&sslmode=verify-full" },
    { DEMO_DATABASE_URL: config.DEMO_DATABASE_URL.replace(/@[^/]+/, "@127.0.0.1") },
    { DATABASE_URL: "placeholder" }, { DIRECT_URL: "placeholder" }, { REDIS_URL: "placeholder" },
    { OPENAI_API_KEY: "placeholder" }, { DASHBOARD_PAYMENT_TOKEN: "placeholder" },
    { PAYMENT_FAULT_ADMIN_TOKEN: "placeholder" }, { PAYMENT_REMEDIATION_TOKEN: "placeholder" },
    { WEBHOOK_SHARED_SECRET: "placeholder" }, { NODE_TLS_REJECT_UNAUTHORIZED: "0" }, { PORT: "90000" },
  ]) {
    assert.throws(() => demoConfiguration({ ...config, ...override }), undefined, JSON.stringify(override));
  }
});

test("the actual demo entry point refuses missing or invalid configuration without echoing it", () => {
  const entry = fileURLToPath(new URL("../src/demo/index.js", import.meta.url));
  for (const env of [
    { NODE_ENV: "production" },
    { ...config, DEMO_DATABASE_URL: "not-a-db://secret-placeholder" },
  ]) {
    const child = spawnSync(process.execPath, [entry], { env, encoding: "utf8", timeout: 5000 });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Demonstration API could not start/);
    assert.doesNotMatch(child.stderr + child.stdout, /secret-placeholder|API ready/);
  }
});

test("the demo responds only to the allowlisted reads and rejects private routes and methods", async t => {
  const fetchDemo = await listen(t, { overview: () => ({ total: 3 }) });
  const result = await fetchDemo(base + "/overview", { headers: { Origin: origin } });
  assert.deepEqual(await result.json(), { total: 3 });
  assert.equal(result.headers.get("access-control-allow-origin"), origin);
  assert.equal(result.headers.get("access-control-allow-credentials"), null);
  assert.equal(result.headers.get("set-cookie"), null);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(result.headers.get("x-content-type-options"), "nosniff");

  for (const path of ["/session", "/login", "/logout", "/plans", "/audit", "/executions",
    `/incidents/${incident}/pipeline`, `/incidents/${incident}/contexts`, `/incidents/${incident}/reports`]) {
    assert.equal((await fetchDemo(base + path)).status, 404, path);
  }
  for (const path of ["/api/v1/alerts", "/ready", "/metrics", "/admin/faults", "/api/v1/Dashboard/overview"]) {
    assert.equal((await fetchDemo(path)).status, 404, path);
  }
  for (const method of ["POST", "HEAD", "DELETE", "OPTIONS"]) {
    assert.equal((await fetchDemo(base + "/overview", { method })).status, 405, method);
  }
  for (const headers of [{ Authorization: "Bearer placeholder" }, { Cookie: "session=placeholder" }]) {
    assert.equal((await fetchDemo(base + "/overview", { headers })).status, 400);
  }
  const foreign = await fetchDemo(base + "/overview", { headers: { Origin: "https://untrusted.example" } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get("access-control-allow-origin"), null);
});

test("query validation rejects unexpected selectors, oversized requests, and unknown records", async t => {
  const calls = [];
  const fetchDemo = await listen(t, {
    incidents: (...params) => { calls.push(params); return { items: [] }; },
    evidence: id => { assert.equal(id, incident); return undefined; },
  });
  for (const query of ["?page=26", "?limit=21", "?limit=1&limit=2", "?sort=unlisted", "?status=INVALID",
    "?q=%ff", "?q=%00", "?q=" + "x".repeat(81), "?service[]=payments", "?id=" + incident]) {
    assert.equal((await fetchDemo(base + "/incidents" + query)).status, 400, query);
  }
  assert.equal(calls.length, 0);
  assert.equal((await fetchDemo(base + "/incidents?q=Pay%27s+%25&limit=15&sort=updatedAt")).status, 200);
  assert.deepEqual(calls[0][0], { page: 1, limit: 15 });
  assert.equal(calls[0][1].q, "Pay's %");
  assert.equal((await fetchDemo(base + "/overview?" + "q".repeat(1024))).status, 414);
  assert.equal((await fetchDemo(base + "/overview", { method: "POST", body: "unexpected data" })).status, 413);
  assert.equal((await fetchDemo(base + "/incidents/not-an-id/demo-evidence")).status, 400);
  assert.equal((await fetchDemo(base + `/incidents/${incident}/demo-evidence?incidentId=${incident}`)).status, 400);
  assert.equal((await fetchDemo(base + `/incidents/${incident}/demo-evidence`)).status, 404);
});

test("global rate and in-flight budgets ignore forwarding headers and recover after pressure", async t => {
  let now = 0;
  const fetchDemo = await listen(t, { overview: () => ({ total: 0 }) }, { clock: () => now, burst: 2, perMinute: 60 });
  for (const expected of [200, 200, 429]) {
    const response = await fetchDemo(base + "/overview", { headers: { "X-Forwarded-For": `192.0.2.${expected % 100}` } });
    assert.equal(response.status, expected);
    await response.text();
  }
  now = 1000;
  assert.equal((await fetchDemo(base + "/overview")).status, 200);

  let pressure = 0;
  let release;
  let ready;
  const allActive = new Promise(resolve => { ready = resolve; });
  const slow = new Promise(resolve => { release = resolve; });
  const fetchSlow = await listen(t, { overview: async () => {
    if (++pressure === 12) ready();
    await slow;
    return { total: 0 };
  } });
  const concurrent = Array.from({ length: 12 }, () => fetchSlow(base + "/overview"));
  try {
    await allActive;
    assert.equal((await fetchSlow(base + "/overview")).status, 429);
  } finally {
    release();
    for (const response of await Promise.all(concurrent)) assert.equal(response.status, 200);
  }
  assert.equal((await fetchSlow(base + "/overview")).status, 200);
});

test("error details and oversize response contents are confined to the server", async t => {
  const fetchDemo = await listen(t, {
    overview: () => { throw new Error("hidden-database-credential"); },
    incident: () => ({ text: "oversize-value".repeat(4000) }),
  });
  for (const path of ["/overview", `/incidents/${incident}`]) {
    const response = await fetchDemo(base + path);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "Demo data unavailable" });
  }
});
