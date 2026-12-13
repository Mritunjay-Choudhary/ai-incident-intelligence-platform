import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
const { persistAlertmanagerPayload } = await import("../src/services/alertPersistence.js");

class InMemoryPrisma {
  state = {
    alerts: new Map(),
    incidents: new Map(),
    incidentAlert: new Set(),
    events: [],
    outbox: new Map(),
  };

  transactionTail = Promise.resolve();

  constructor() {
    this.alert = {
      createMany: this.createAlerts.bind(this),
      update: this.updateAlert.bind(this),
    };
    this.alertEvent = { create: this.createEvent.bind(this) };
    this.incident = {
      upsert: this.upsertIncident.bind(this),
      findMany: this.findIncidents.bind(this),
      update: this.updateIncident.bind(this),
      updateMany: this.updateIncidents.bind(this),
    };
    this.incidentAlert = { createMany: this.createIncidentAlerts.bind(this) };
    this.outbox = { create: this.createOutboxRecord.bind(this) };
  }

  async $transaction(callback) {
    const previous = this.transactionTail;
    let release;
    this.transactionTail = new Promise((resolve) => {
      release = resolve;
    });
    await previous;

    const before = structuredClone(this.state);

    try {
      return await callback(this);
    } catch (error) {
      this.state = before;
      throw error;
    } finally {
      release();
    }
  }

  async createAlerts({ data }) {
    let count = 0;

    for (const alertData of data) {
      if (this.state.alerts.has(alertData.fingerprint)) {
        continue;
      }

      this.state.alerts.set(alertData.fingerprint, {
        id: randomUUID(),
        ...structuredClone(alertData),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      count += 1;
    }

    return { count };
  }

  async $queryRaw(_query, fingerprint) {
    const alert = this.state.alerts.get(fingerprint);
    return alert ? [{
      id: alert.id,
      currentStatus: alert.currentStatus,
      startsAt: alert.startsAt,
      endsAt: alert.endsAt,
    }] : [];
  }

  async updateAlert({ where, data }) {
    const alert = [...this.state.alerts.values()].find(({ id }) => id === where.id);
    Object.assign(alert, structuredClone(data), { updatedAt: new Date() });
    return structuredClone(alert);
  }

  async createEvent({ data }) {
    const event = { id: randomUUID(), receivedAt: new Date(), ...structuredClone(data) };
    this.state.events.push(event);
    return structuredClone(event);
  }

  async upsertIncident({ where, create, update }) {
    let incident = [...this.state.incidents.values()].find(
      ({ groupKey }) => groupKey === where.groupKey
    );

    if (!incident) {
      incident = {
        id: randomUUID(),
        initialContextCollectionId: null,
        ...structuredClone(create),
        updatedAt: new Date(),
      };
      this.state.incidents.set(incident.id, incident);
    } else {
      Object.assign(incident, structuredClone(update), { updatedAt: new Date() });
    }

    return structuredClone(incident);
  }

  async createIncidentAlerts({ data }) {
    let count = 0;

    for (const relation of data) {
      const key = `${relation.incidentId}:${relation.alertId}`;
      if (!this.state.incidentAlert.has(key)) {
        this.state.incidentAlert.add(key);
        count += 1;
      }
    }

    return { count };
  }

  async createOutboxRecord({ data }) {
    if (this.state.outbox.has(data.collectionId)) {
      throw Object.assign(new Error("duplicate collectionId"), { code: "P2002" });
    }
    const record = {
      id: randomUUID(),
      status: "PENDING",
      attemptCount: 0,
      createdAt: new Date(),
      ...structuredClone(data),
    };
    this.state.outbox.set(record.collectionId, record);
    return structuredClone(record);
  }

  async findIncidents({ where, select }) {
    const alertIds = new Set(where.OR[1].alerts.some.alertId.in);
    const incidentIds = new Set([
      where.OR[0].id,
      ...[...this.state.incidentAlert]
        .filter((key) => alertIds.has(key.split(":")[1]))
        .map((key) => key.split(":")[0]),
    ]);

    return [...this.state.incidents.values()]
      .filter(({ id }) => incidentIds.has(id))
      .map((incident) => ({
        id: incident.id,
        status: incident.status,
        initialContextCollectionId: incident.initialContextCollectionId,
        ...(select.startedAt && { startedAt: incident.startedAt }),
        resolvedAt: incident.resolvedAt,
        alerts: [...this.state.incidentAlert]
          .filter((key) => key.startsWith(`${incident.id}:`))
          .map((key) => {
            const alertId = key.split(":")[1];
            const alert = [...this.state.alerts.values()].find(({ id }) => id === alertId);
            return { alert: { currentStatus: alert.currentStatus, startsAt: alert.startsAt } };
          }),
      }));
  }

  async updateIncident({ where, data }) {
    const incident = this.state.incidents.get(where.id);
    Object.assign(incident, structuredClone(data), { updatedAt: new Date() });
    return structuredClone(incident);
  }

  async updateIncidents({ where, data }) {
    const incident = this.state.incidents.get(where.id);
    if (!incident || incident.initialContextCollectionId !== where.initialContextCollectionId) {
      return { count: 0 };
    }
    Object.assign(incident, structuredClone(data), { updatedAt: new Date() });
    return { count: 1 };
  }

  get incidentRows() {
    return [...this.state.incidents.values()];
  }
}

function alert({ fingerprint, status, startsAt, endsAt = "0001-01-01T00:00:00Z" }) {
  return {
    status,
    labels: { alertname: "ApiDown", service: "api", severity: "high" },
    annotations: { summary: "API is unavailable" },
    startsAt,
    endsAt,
    generatorURL: "http://prometheus.example/graph",
    fingerprint,
  };
}

function payload(alerts, { groupKey = "{service=api}", truncatedAlerts = 0 } = {}) {
  return {
    version: "4",
    groupKey,
    truncatedAlerts,
    status: alerts.some(({ status }) => status === "firing") ? "firing" : "resolved",
    receiver: "incident-ingestion",
    groupLabels: { service: "api" },
    commonLabels: { service: "api" },
    commonAnnotations: { summary: "API is unavailable" },
    externalURL: "http://alertmanager.example",
    alerts,
  };
}

function incidentFor(client, groupKey = "{service=api}") {
  return client.incidentRows.find((incident) => incident.groupKey === groupKey);
}

test("a delayed firing notification cannot revert a resolved alert in the same lifecycle", async () => {
  const client = new InMemoryPrisma();
  const startsAt = "2026-12-09T10:00:00Z";

  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-a", status: "resolved", startsAt, endsAt: "2026-12-09T10:10:00Z" }),
  ]), client);
  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-a", status: "firing", startsAt, endsAt: "2026-12-09T10:15:00Z" }),
  ]), client);

  assert.equal(client.state.alerts.get("fp-a").currentStatus, "RESOLVED");
  assert.equal(client.state.events.length, 2);
  assert.equal(incidentFor(client).status, "RESOLVED");
});

test("a notification from an older lifecycle cannot overwrite the current lifecycle", async () => {
  const client = new InMemoryPrisma();

  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-a", status: "firing", startsAt: "2026-12-09T10:00:00Z" }),
  ]), client);
  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-a", status: "firing", startsAt: "2026-12-09T11:00:00Z" }),
  ]), client);
  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-a", status: "resolved", startsAt: "2026-12-09T10:00:00Z", endsAt: "2026-12-09T10:30:00Z" }),
  ]), client);

  assert.equal(client.state.alerts.get("fp-a").currentStatus, "FIRING");
  assert.equal(client.state.alerts.get("fp-a").startsAt.toISOString(), "2026-12-09T11:00:00.000Z");
});

test("a newer lifecycle is accepted for the same fingerprint", async () => {
  const client = new InMemoryPrisma();

  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-a", status: "resolved", startsAt: "2026-12-09T10:00:00Z", endsAt: "2026-12-09T10:30:00Z" }),
  ]), client);
  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-a", status: "firing", startsAt: "2026-12-09T11:00:00Z" }),
  ]), client);

  assert.equal(client.state.alerts.get("fp-a").currentStatus, "FIRING");
  assert.equal(incidentFor(client).status, "FIRING");
  assert.equal(incidentFor(client).resolvedAt, null);
});

test("incident startedAt is selected and recalculated from all associated alerts", async () => {
  const client = new InMemoryPrisma();

  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-a", status: "firing", startsAt: "2026-12-09T10:00:00Z" }),
  ]), client);
  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-b", status: "firing", startsAt: "2026-12-09T09:00:00Z" }),
  ]), client);

  assert.equal(incidentFor(client).startedAt.toISOString(), "2026-12-09T09:00:00.000Z");
});

test("missing or invalid related start dates do not crash or invent an incident date", async () => {
  for (const returnedAlerts of [
    [],
    [{ alert: { currentStatus: "FIRING", startsAt: null } }],
    [{ alert: { currentStatus: "FIRING", startsAt: new Date("invalid") } }],
  ]) {
    const client = new InMemoryPrisma();
    const originalStartedAt = new Date("2026-12-09T10:00:00Z");
    const findIncidents = client.incident.findMany;

    client.incident.findMany = async (query) => {
      const incidents = await findIncidents(query);
      return incidents.map((incident) => ({
        ...incident,
        alerts: structuredClone(returnedAlerts),
      }));
    };

    await persistAlertmanagerPayload(payload([
      alert({ fingerprint: "fp-no-start-date", status: "firing", startsAt: originalStartedAt.toISOString() }),
    ]), client);

    assert.equal(incidentFor(client).startedAt.getTime(), originalStartedAt.getTime());
  }
});

test("truncated notifications do not resolve an incident from incomplete state", async () => {
  const client = new InMemoryPrisma();
  const startsAt = "2026-12-09T10:00:00Z";

  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-a", status: "firing", startsAt }),
    alert({ fingerprint: "fp-b", status: "firing", startsAt }),
  ]), client);
  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-a", status: "resolved", startsAt, endsAt: "2026-12-09T10:20:00Z" }),
  ], { truncatedAlerts: 1 }), client);

  assert.equal(incidentFor(client).status, "FIRING");
  assert.equal(client.state.alerts.get("fp-b").currentStatus, "FIRING");
  assert.equal(client.state.events.length, 3);

  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-a", status: "resolved", startsAt, endsAt: "2026-12-09T10:20:00Z" }),
    alert({ fingerprint: "fp-b", status: "resolved", startsAt, endsAt: "2026-12-09T10:21:00Z" }),
  ]), client);

  assert.equal(incidentFor(client).status, "RESOLVED");
  assert.equal(client.state.events.length, 5);
});

test("a changed shared alert refreshes every incident associated with its fingerprint", async () => {
  const client = new InMemoryPrisma();
  const startsAt = "2026-12-09T10:00:00Z";
  const sharedAlert = alert({ fingerprint: "fp-shared", status: "firing", startsAt });

  await persistAlertmanagerPayload(payload([sharedAlert], { groupKey: "group-a" }), client);
  await persistAlertmanagerPayload(payload([sharedAlert], { groupKey: "group-b" }), client);
  await persistAlertmanagerPayload(payload([
    alert({
      fingerprint: "fp-shared",
      status: "resolved",
      startsAt: "2026-12-09T11:00:00Z",
      endsAt: "2026-12-09T11:20:00Z",
    }),
  ], { groupKey: "group-a" }), client);

  assert.equal(incidentFor(client, "group-a").status, "RESOLVED");
  assert.equal(incidentFor(client, "group-b").status, "RESOLVED");
  assert.equal(incidentFor(client, "group-a").startedAt.toISOString(), "2026-12-09T11:00:00.000Z");
  assert.equal(incidentFor(client, "group-b").startedAt.toISOString(), "2026-12-09T11:00:00.000Z");
});

test("repeated concurrent notifications do not duplicate alerts, incidents, or relationships", async () => {
  const client = new InMemoryPrisma();
  const notification = payload([
    alert({ fingerprint: "fp-a", status: "firing", startsAt: "2026-12-09T10:00:00Z" }),
  ]);

  await Promise.all(
    Array.from({ length: 8 }, () => persistAlertmanagerPayload(notification, client))
  );

  assert.equal(client.state.alerts.size, 1);
  assert.equal(client.state.incidents.size, 1);
  assert.equal(client.state.incidentAlert.size, 1);
  assert.equal(client.state.events.length, 8);
  assert.equal(client.state.outbox.size, 1);
});

test("a newly FIRING incident creates exactly one initial Outbox record", async () => {
  const client = new InMemoryPrisma();

  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-first-firing", status: "firing", startsAt: "2026-12-09T10:00:00Z" }),
  ]), client);

  assert.equal(incidentFor(client).status, "FIRING");
  assert.equal(client.state.outbox.size, 1);
  const [outboxRecord] = client.state.outbox.values();
  assert.equal(outboxRecord.incidentId, incidentFor(client).id);
  assert.equal(outboxRecord.status, "PENDING");
  assert.equal(incidentFor(client).initialContextCollectionId, outboxRecord.collectionId);
});

test("payment service alert labels, including service identity, are preserved in persistence", async () => {
  const client = new InMemoryPrisma();
  const firingAlert = alert({
    fingerprint: "fp-payment-service-label",
    status: "firing",
    startsAt: "2026-12-09T10:00:00Z",
  });
  firingAlert.labels.service = "payment-service";

  await persistAlertmanagerPayload(payload([firingAlert]), client);

  assert.equal(client.state.alerts.get("fp-payment-service-label").labels.service, "payment-service");
});

test("repeated notifications do not create another initial context run", async () => {
  const client = new InMemoryPrisma();
  const notification = payload([
    alert({ fingerprint: "fp-repeat", status: "firing", startsAt: "2026-12-09T10:00:00Z" }),
  ]);

  await persistAlertmanagerPayload(notification, client);
  await persistAlertmanagerPayload(notification, client);
  await persistAlertmanagerPayload(notification, client);

  assert.equal(client.state.outbox.size, 1);
  assert.equal(client.state.events.length, 3);
});

test("concurrent notifications cannot create duplicate initial context runs", async () => {
  const client = new InMemoryPrisma();
  const notification = payload([
    alert({ fingerprint: "fp-concurrent-outbox", status: "firing", startsAt: "2026-12-09T10:00:00Z" }),
  ]);

  await Promise.all(Array.from({ length: 12 }, () => persistAlertmanagerPayload(notification, client)));

  assert.equal(client.state.outbox.size, 1);
  assert.equal(client.state.incidents.size, 1);
});

test("an incident can have a later Outbox run with a new collectionId", async () => {
  const client = new InMemoryPrisma();
  await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-multiple-runs", status: "firing", startsAt: "2026-12-09T10:00:00Z" }),
  ]), client);

  const incident = incidentFor(client);
  const initialCollectionId = incident.initialContextCollectionId;
  const laterCollectionId = randomUUID();
  await client.outbox.create({
    data: { incidentId: incident.id, collectionId: laterCollectionId },
  });

  assert.notEqual(laterCollectionId, initialCollectionId);
  assert.equal(client.state.outbox.size, 2);
  assert.deepEqual(
    [...client.state.outbox.values()].map(({ incidentId }) => incidentId),
    [incident.id, incident.id]
  );
});

test("an empty notification batch remains a no-op", async () => {
  const client = new InMemoryPrisma();

  assert.equal(await persistAlertmanagerPayload(payload([]), client), 0);
  assert.equal(client.state.incidents.size, 0);
  assert.equal(client.state.alerts.size, 0);
});

test("P2034 retries are bounded to three attempts", async () => {
  let attempts = 0;
  const client = {
    async $transaction() {
      attempts += 1;
      if (attempts < 3) {
        throw Object.assign(new Error("write conflict"), { code: "P2034" });
      }
      return 1;
    },
  };

  assert.equal(await persistAlertmanagerPayload(payload([
    alert({ fingerprint: "fp-retry", status: "firing", startsAt: "2026-12-09T10:00:00Z" }),
  ]), client), 1);
  assert.equal(attempts, 3);
});

test("P2028 is reported and propagated without a conflict retry", async () => {
  let attempts = 0;
  const client = {
    async $transaction() {
      attempts += 1;
      throw Object.assign(new Error("Unable to start a transaction in the given time"), {
        code: "P2028",
      });
    },
  };

  await assert.rejects(
    persistAlertmanagerPayload(payload([
      alert({ fingerprint: "fp-timeout", status: "firing", startsAt: "2026-12-09T10:00:00Z" }),
    ]), client),
    { code: "P2028" }
  );
  assert.equal(attempts, 1);
});
