import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

const simulator = "http://127.0.0.1:15001";
const dashboard = "http://127.0.0.1:15173/api/v1/dashboard";
const admin = { authorization: "Bearer m221_disposable_simulator_admin_token" };
const json = { "Content-Type": "application/json" };
const rule = "HighPaymentServiceErrorRate";
const deadline = Date.now() + 360_000;
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stopping = true; });

async function request(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`${new URL(url).pathname} returned ${response.status}`);
  return response.json();
}

function status() {
  return request(simulator + "/api/faults", { headers: admin });
}

function toggle(enabled) {
  return request(simulator + "/api/faults/error", {
    method: "POST", headers: { ...admin, ...json }, body: JSON.stringify({ enabled }),
  });
}

async function observe() {
  const [prom, am, incidents] = await Promise.all([
    request("http://127.0.0.1:19090/api/v1/alerts"),
    request("http://127.0.0.1:19093/api/v2/alerts"),
    request(dashboard + "/incidents"),
  ]);
  const incident = incidents.items.find(({ title }) => title === "High Payment Service error rate");
  const pipeline = incident && await request(dashboard + "/incidents/" + incident.id + "/pipeline");
  return {
    rule: prom.data.alerts.find((alert) => alert.labels.alertname === rule)?.state ?? "inactive",
    alertmanager: am.find((alert) => alert.labels.alertname === rule)?.status.state ?? "inactive",
    incident: incident && { id: incident.id, state: incident.status },
    collection: pipeline?.context.state,
    stages: pipeline && Object.fromEntries(Object.entries(pipeline.stages).map(([kind, value]) => [kind, value.state])),
  };
}

async function payments(n, expected) {
  const response = await fetch(simulator + "/api/payments", {
    method: "POST", headers: json, signal: AbortSignal.timeout(5_000),
    body: JSON.stringify({ orderId: "m221-" + n, amount: 10 }),
  });
  assert.equal(response.status, expected);
  await response.arrayBuffer();
}

function record(event, details = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...details }));
}

const baseline = await status();
assert.deepEqual(baseline, { errorEnabled: false, latencyEnabled: false, delayMs: 0 });
let n = 0;
let previous;
try {
  // Allow an initial pair of healthy scrapes to enter the evidence window.
  for (let i = 0; i < 35; i++) {
    if (stopping) throw new Error("Acceptance traffic was interrupted");
    await payments(++n, 200);
    await wait(1_000);
  }
  await toggle(true);
  record("fault-enabled");
  let completed = false;
  while (!stopping && Date.now() < deadline) {
    await Promise.all(Array.from({ length: 3 }, () => payments(++n, 500)));
    if (n % 9 === 2) {
      const observed = await observe();
      if (JSON.stringify(observed) !== previous) record("observed", observed);
      previous = JSON.stringify(observed);
      if (observed.stages?.RECOMMENDATION === "COMPLETED") {
        completed = true;
        break;
      }
      if (Object.values(observed.stages ?? {}).includes("FAILED")) throw new Error("A pipeline stage failed");
    }
    await wait(1_000);
  }
  assert.ok(completed, "Expected a completed recommendation before timeout");
} finally {
  await toggle(false);
  assert.deepEqual(await status(), baseline);
  record("fault-restored", { requests: n });
}

while (!stopping && Date.now() < deadline) {
  await payments(++n, 200);
  const observed = await observe();
  if (JSON.stringify(observed) !== previous) record("observed", observed);
  previous = JSON.stringify(observed);
  if (observed.incident?.state === "RESOLVED" && observed.rule === "inactive") {
    record("traffic-stopped", { requests: n });
    break;
  }
  await wait(2_000);
}
assert.equal((await observe()).incident?.state, "RESOLVED");
