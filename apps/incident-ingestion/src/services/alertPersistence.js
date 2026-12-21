import { randomUUID } from "node:crypto";
import { prisma, transactionOptions, databasePool } from "../config/database.js";

const ALERT_STATUS_MAP = {
  firing: "FIRING",
  resolved: "RESOLVED",
};

const INCIDENT_SEVERITY_MAP = Object.assign(Object.create(null), {
  critical: "CRITICAL",
  high: "HIGH",
  medium: "MEDIUM",
  warning: "MEDIUM",
  low: "LOW",
  info: "LOW",
});

const INCIDENT_SEVERITY_RANK = {
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
};

const ZERO_ALERT_ENDS_AT = Date.parse("0001-01-01T00:00:00Z");
const MAX_TRANSACTION_ATTEMPTS = 3;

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

function compareEndsAt(incomingEndsAt, currentEndsAt) {
  if (incomingEndsAt === null && currentEndsAt === null) {
    return 0;
  }

  if (incomingEndsAt === null) {
    return -1;
  }

  if (currentEndsAt === null) {
    return 1;
  }

  return incomingEndsAt.getTime() - currentEndsAt.getTime();
}

// Alertmanager has no notification sequence number. Use startsAt as a lifecycle
// boundary, make RESOLVED terminal within that lifecycle, and use endsAt only as
// a monotonic tie-breaker for repeated notifications with the same state.
function shouldApplyAlertUpdate(currentAlert, incomingAlert) {
  const incomingStartsAt = Date.parse(incomingAlert.startsAt);
  const currentStartsAt = currentAlert.startsAt.getTime();

  if (incomingStartsAt !== currentStartsAt) {
    return incomingStartsAt > currentStartsAt;
  }

  const incomingStatus = toAlertStatus(incomingAlert.status);

  if (currentAlert.currentStatus === "RESOLVED") {
    if (incomingStatus === "FIRING") {
      return false;
    }

    return compareEndsAt(toEndsAt(incomingAlert.endsAt), currentAlert.endsAt) >= 0;
  }

  if (incomingStatus === "RESOLVED") {
    return true;
  }

  return compareEndsAt(toEndsAt(incomingAlert.endsAt), currentAlert.endsAt) >= 0;
}

function firstNonEmptyString(...values) {
  return values.find((value) => typeof value === "string" && value.trim() !== "");
}

function asValidDate(value) {
  if (value === null || value === undefined) {
    return null;
  }

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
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

async function refreshAffectedIncidents(transaction, incidentId, alertIds, isTruncated) {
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
      initialContextCollectionId: true,
      startedAt: true,
      resolvedAt: true,
      alerts: {
        select: {
          alert: {
            select: { currentStatus: true, startsAt: true },
          },
        },
      },
    },
  });

  for (const incident of incidents) {
    const relatedAlerts = incident.alerts ?? [];
    const hasFiringAlert = relatedAlerts.some(
      ({ alert }) => alert?.currentStatus === "FIRING"
    );
    const earliestStartsAt = relatedAlerts
      .map(({ alert }) => asValidDate(alert?.startsAt))
      .filter((startsAt) => startsAt !== null)
      .reduce(
        (earliest, startsAt) =>
          earliest === null || startsAt < earliest ? startsAt : earliest,
        null
      );
    const currentStartedAt = asValidDate(incident.startedAt);
    const data = {};

    if (
      earliestStartsAt !== null &&
      (currentStartedAt === null ||
        earliestStartsAt.getTime() !== currentStartedAt.getTime())
    ) {
      data.startedAt = earliestStartsAt;
    }

    if (hasFiringAlert) {
      if (incident.status !== "FIRING" || incident.resolvedAt !== null) {
        data.status = "FIRING";
        data.resolvedAt = null;
      }

      if (incident.initialContextCollectionId == null) {
        const collectionId = randomUUID();
        // Compare-and-set is safe when concurrent notifications both observe
        // a null marker: only one transaction can claim the initial run.
        const claimed = await transaction.incident.updateMany({
          where: {
            id: incident.id,
            initialContextCollectionId: null,
          },
          data: { initialContextCollectionId: collectionId },
        });

        if (claimed.count === 1) {
          await transaction.outbox.create({
            data: { collectionId, incidentId: incident.id },
          });
        }
      }
    } else if (
      !isTruncated &&
      (incident.status !== "RESOLVED" || incident.resolvedAt === null)
    ) {
      data.status = "RESOLVED";
      data.resolvedAt = new Date();
    }

    if (Object.keys(data).length > 0) {
      await transaction.incident.update({
        where: { id: incident.id },
        data,
      });
    }
  }
}

async function persistPayloadInTransaction(transaction, payload) {
  const { alerts, groupKey } = payload;

  if (alerts.length === 0) {
    return 0;
  }

  const alertIds = new Set();

  // Lock fingerprints in a stable order so overlapping batches acquire Alert rows
  // consistently and make their lifecycle decisions against the latest stored row.
  const orderedAlerts = [...alerts].sort((left, right) =>
    left.fingerprint.localeCompare(right.fingerprint)
  );

  for (const alert of orderedAlerts) {
    const currentStatus = toAlertStatus(alert.status);
    const startsAt = new Date(Date.parse(alert.startsAt));
    const endsAt = toEndsAt(alert.endsAt);
    const alertData = {
      fingerprint: alert.fingerprint,
      alertName: alert.labels.alertname || "unknown",
      currentStatus,
      labels: alert.labels,
      annotations: alert.annotations,
      startsAt,
      endsAt,
      updatedAt: new Date(),
    };

    // Insert only when absent. A concurrent insert with the same unique
    // fingerprint waits on PostgreSQL's unique index; the following row lock
    // then reads whichever record committed first.
    await transaction.alert.createMany({
      data: [alertData],
      skipDuplicates: true,
    });

    const lockedAlerts = await transaction.$queryRaw`
      SELECT "id", "currentStatus", "startsAt", "endsAt"
      FROM "Alert"
      WHERE "fingerprint" = ${alert.fingerprint}
      FOR UPDATE
    `;
    const savedAlert = lockedAlerts[0];

    if (!savedAlert) {
      throw new Error(`Alert could not be loaded after insert: ${alert.fingerprint}`);
    }

    if (shouldApplyAlertUpdate(savedAlert, alert)) {
      await transaction.alert.update({
        where: { id: savedAlert.id },
        data: alertData,
      });
    }

    await transaction.alertEvent.create({
      data: {
        alertId: savedAlert.id,
        status: currentStatus,
        payload: alert,
      },
    });

    alertIds.add(savedAlert.id);
  }

  const incidentFields = getIncidentFields(payload);
  const incident = await transaction.incident.upsert({
    where: { groupKey },
    create: {
      groupKey,
      ...incidentFields,
      // Recalculation below sets FIRING or RESOLVED from persisted alert states.
      // OPEN avoids claiming resolution for an incomplete first notification.
      status: "OPEN",
      resolvedAt: null,
      pipelineEligible: true,
    },
    update: {
      title: incidentFields.title,
      service: incidentFields.service,
      severity: incidentFields.severity,
    },
  });

  await transaction.incidentAlert.createMany({
    data: [...alertIds].map((alertId) => ({
      incidentId: incident.id,
      alertId,
    })),
    skipDuplicates: true,
  });

  await refreshAffectedIncidents(
    transaction,
    incident.id,
    [...alertIds],
    payload.truncatedAlerts > 0
  );

  return alerts.length;
}

export async function persistAlertmanagerPayload(payload, prismaClient = prisma) {
  if (payload.alerts.length === 0) {
    return 0;
  }

  for (let attempt = 1; attempt <= MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
    const transactionStartedAt = Date.now();

    try {
      return await prismaClient.$transaction((transaction) =>
        persistPayloadInTransaction(transaction, payload),
        transactionOptions
      );
    } catch (error) {
      // Prisma reports PostgreSQL write conflicts and deadlocks as P2034.
      const elapsedMs = Date.now() - transactionStartedAt;

      if (error.code === "P2028") {
        console.error("Alert persistence transaction could not start or complete", {
          code: error.code,
          elapsedMs,
          ...(prismaClient === prisma && {
            pool: {
              total: databasePool.totalCount,
              idle: databasePool.idleCount,
              waiting: databasePool.waitingCount,
            },
          }),
        });
      }

      if (error.code !== "P2034" || attempt === MAX_TRANSACTION_ATTEMPTS) {
        throw error;
      }

      console.warn("Retrying alert persistence after a PostgreSQL write conflict", {
        attempt,
        nextAttempt: attempt + 1,
      });
    }
  }
}
