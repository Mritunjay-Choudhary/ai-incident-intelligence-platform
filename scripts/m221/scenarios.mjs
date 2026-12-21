import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

const dashboard = "http://127.0.0.1:15173/api/v1/dashboard";
const manager = "http://127.0.0.1:19093/api/v2/alerts";
const webhook = "http://127.0.0.1:13002/api/v1/alerts/webhook";

async function fetchJson(url, body, headers = {}) {
  const response = await fetch(url, {
    ...(body && { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(response.ok, `${new URL(url).pathname} returned ${response.status}`);
  const text = await response.text();
  return text && JSON.parse(text);
}

async function poll(check) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await wait(1_000);
  }
  throw new Error("Acceptance state did not arrive before the deadline");
}

function alert(name, endsAt, startsAt = new Date(Date.now() - 15_000).toISOString()) {
  return {
    labels: { alertname: name, service: "payment-service", severity: "warning" },
    annotations: { summary: name },
    startsAt, endsAt,
  };
}

async function incidentPipeline(title) {
  const { items } = await fetchJson(dashboard + "/incidents");
  const incident = items.find((item) => item.title === title);
  if (incident) return {
    incidentId: incident.id,
    ...await fetchJson(dashboard + "/incidents/" + incident.id + "/pipeline"),
  };
}

async function historical() {
  const token = process.env.ALERTMANAGER_WEBHOOK_TOKEN;
  assert.ok(token, "Set the isolated acceptance webhook token for the historical scenario");
  const item = alert("M221Historical", "0001-01-01T00:00:00Z");
  for (let n = 0; n < 2; n++) {
    await fetchJson(webhook, {
      version: "4", groupKey: "m221-historical", status: "firing", truncatedAlerts: 0, // gitleaks:allow Synthetic incident group fixture.
      receiver: "incident-ingestion", externalURL: "http://alertmanager:9093",
      groupLabels: item.labels, commonLabels: item.labels, commonAnnotations: item.annotations,
      alerts: [{ ...item, status: "firing", generatorURL: "", fingerprint: "m221-historical" }],
    }, { authorization: `Bearer ${token}` });
  }
  const result = await poll(async () => {
    const current = await incidentPipeline("M221Historical");
    return ["RECORDED", "COMPLETED"].includes(current?.context.state) && current;
  });
  assert.equal(result.incidentId, "22110000-1000-4000-8000-000000000001");
  assert.deepEqual(result.stages, {});
  console.log(JSON.stringify({ scenario: "historical", ...result }));
}

async function supplemental(mode) {
  const names = mode === "capacity" ? ["M221CapacityA", "M221CapacityB"] :
    [mode === "quota" ? "M221Quota" : "M221Disabled"];
  const alerts = names.map((name) => alert(name, new Date(Date.now() + 300_000).toISOString()));
  try {
    await fetchJson(manager, alerts);
    const result = await poll(async () => {
      const rows = (await Promise.all(names.map(incidentPipeline))).filter(Boolean);
      if (mode === "disabled") {
        return rows[0]?.stages.RCA?.state === "SKIPPED" && rows;
      }
      if (mode === "quota") {
        return rows[0]?.stages.RCA?.state === "QUOTA_DEFERRED" &&
          Date.parse(rows[0].stages.RCA.availableAt) > Date.now() + 60_000 && rows;
      }
      return rows.length === names.length && rows.every(({ stages }) => stages.RECOMMENDATION?.state === "COMPLETED") && rows;
    });
    for (const [index, row] of result.entries()) console.log(JSON.stringify({ scenario: names[index], ...row }));
  } finally {
    await fetchJson(manager, alerts.map((item) => ({ ...item, endsAt: new Date().toISOString() })));
  }
}

const [mode] = process.argv.slice(2);
if (mode === "historical") await historical();
else if (["capacity", "quota", "disabled"].includes(mode)) await supplemental(mode);
else throw new Error("Expected historical, capacity, quota, or disabled");
