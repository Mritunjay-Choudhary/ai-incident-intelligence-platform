import { prisma } from "../config/database.js";

const ALERT_STATUS_MAP = {
  firing: "FIRING",
  resolved: "RESOLVED",
};

const INCIDENT_SEVERITY_MAP = {
  critical: "CRITICAL",
  high: "HIGH",
  medium: "MEDIUM",
  warning: "MEDIUM",
  low: "LOW",
  info: "LOW",
};

const INCIDENT_SEVERITY_RANK = {
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
};

const ZERO_ALERT_ENDS_AT = Date.parse("0001-01-01T00:00:00Z");

function toAlertStatus(status) {
  const mappedStatus = ALERT_STATUS_MAP[status];

  if (!mappedStatus) {
    throw new Error(`Unsupported Alertmanager status: ${status}`);
  }

  return mappedStatus;
}

function toEndsAt(endsAt) {
  const timestamp = Date.parse(endsAt);
  return timestamp === ZERO_ALERT_ENDS_AT ? null : new Date(timestamp);
}

function firstNonEmptyString(...values) {
  return values.find((value) => typeof value === "string" && value.trim() !== "");
}

function getIncidentFields(payload) {
  const alertNames = payload.alerts.map((alert) => alert.labels.alertname);
  const services = payload.alerts.map((alert) => alert.labels.service);
  const severities = payload.alerts.map((alert) => {
    const value = alert.labels.severity?.toLowerCase();
    return INCIDENT_SEVERITY_MAP[value] ?? "MEDIUM";
  });

  const severity = severities.reduce((highest, candidate) =>
    INCIDENT_SEVERITY_RANK[candidate] > INCIDENT_SEVERITY_RANK[highest]
      ? candidate
      : highest
  );

  return {
    title:
      firstNonEmptyString(
        payload.commonAnnotations.summary,
        payload.commonLabels.alertname,
        payload.groupLabels.alertname,
        ...alertNames,
        payload.groupKey
      ) ?? payload.groupKey,
    service:
      firstNonEmptyString(
        payload.commonLabels.service,
        payload.groupLabels.service,
        ...services
      ) ?? "unknown",
    severity,
    startedAt: new Date(
      Math.min(...payload.alerts.map((alert) => Date.parse(alert.startsAt)))
    ),
  };
}

async function refreshIncidentStatuses(transaction, incidentId, alertIds) {
  const incidents = await transaction.incident.findMany({
    where: {
      OR: [
        { id: incidentId },
        { alerts: { some: { alertId: { in: alertIds } } } },
      ],
    },
    select: {
      id: true,
      status: true,
      resolvedAt: true,
      alerts: {
        select: {
          alert: {
            select: { currentStatus: true },
          },
        },
      },
    },
  });

  for (const incident of incidents) {
    const hasFiringAlert = incident.alerts.some(
      ({ alert }) => alert.currentStatus === "FIRING"
    );

    if (hasFiringAlert) {
      if (incident.status !== "FIRING" || incident.resolvedAt !== null) {
        await transaction.incident.update({
          where: { id: incident.id },
          data: { status: "FIRING", resolvedAt: null },
        });
      }
    } else if (incident.status !== "RESOLVED") {
      await transaction.incident.update({
        where: { id: incident.id },
        data: { status: "RESOLVED", resolvedAt: new Date() },
      });
    }
  }
}

export async function persistAlertmanagerPayload(payload) {
  const { alerts, groupKey } = payload;

  if (alerts.length === 0) {
    return 0;
  }

  return prisma.$transaction(async (transaction) => {
    const incidentFields = getIncidentFields(payload);
    const hasIncomingFiringAlert = alerts.some((alert) => alert.status === "firing");
    const incident = await transaction.incident.upsert({
      where: { groupKey },
      create: {
        groupKey,
        ...incidentFields,
        status: hasIncomingFiringAlert ? "FIRING" : "RESOLVED",
        resolvedAt: hasIncomingFiringAlert ? null : new Date(),
      },
      update: {
        title: incidentFields.title,
        service: incidentFields.service,
        severity: incidentFields.severity,
      },
    });

    const alertIds = new Set();

    for (const alert of alerts) {
      const currentStatus = toAlertStatus(alert.status);
      const startsAt = new Date(Date.parse(alert.startsAt));
      const endsAt = toEndsAt(alert.endsAt);

      const savedAlert = await transaction.alert.upsert({
        where: { fingerprint: alert.fingerprint },
        create: {
          fingerprint: alert.fingerprint,
          alertName: alert.labels.alertname || "unknown",
          currentStatus,
          labels: alert.labels,
          annotations: alert.annotations,
          startsAt,
          endsAt,
        },
        update: {
          currentStatus,
          labels: alert.labels,
          annotations: alert.annotations,
          startsAt,
          endsAt,
        },
      });

      await transaction.alertEvent.create({
        data: {
          alertId: savedAlert.id,
          status: currentStatus,
          payload: alert,
        },
      });

      alertIds.add(savedAlert.id);
    }

    await transaction.incidentAlert.createMany({
      data: [...alertIds].map((alertId) => ({
        incidentId: incident.id,
        alertId,
      })),
      skipDuplicates: true,
    });

    await refreshIncidentStatuses(transaction, incident.id, [...alertIds]);

    return alerts.length;
  });
}
