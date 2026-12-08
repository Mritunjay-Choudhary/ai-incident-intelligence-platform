import express from "express";
import { persistAlertmanagerPayload } from "../services/alertPersistence.js";

const router = express.Router();
const ALERT_STATUSES = new Set(["firing", "resolved"]);
const RFC3339_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringMap(value) {
  return isObject(value) && Object.values(value).every((item) => typeof item === "string");
}

function isRfc3339Timestamp(value) {
  if (typeof value !== "string") {
    return false;
  }

  const match = RFC3339_TIMESTAMP.exec(value);
  if (!match) {
    return false;
  }

  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const isLeapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth[month - 1] &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    Number.isFinite(Date.parse(value))
  );
}

function validateWebhookPayload(payload) {
  if (!isObject(payload)) {
    return ["Request body must be a JSON object"];
  }

  const errors = [];

  if (payload.version !== "4") {
    errors.push('version must be the string "4"');
  }

  if (typeof payload.groupKey !== "string" || payload.groupKey.trim() === "") {
    errors.push("groupKey must be a non-empty string");
  }

  if (!Number.isInteger(payload.truncatedAlerts) || payload.truncatedAlerts < 0) {
    errors.push("truncatedAlerts must be a non-negative integer");
  }

  if (typeof payload.status === "string" && !ALERT_STATUSES.has(payload.status)) {
    errors.push('status must be either "firing" or "resolved"');
  } else if (typeof payload.status !== "string") {
    errors.push("status must be a string");
  }

  if (typeof payload.receiver !== "string" || payload.receiver.trim() === "") {
    errors.push("receiver must be a non-empty string");
  }

  for (const field of ["groupLabels", "commonLabels", "commonAnnotations"]) {
    if (!isStringMap(payload[field])) {
      errors.push(`${field} must be an object with string values`);
    }
  }

  if (typeof payload.externalURL !== "string") {
    errors.push("externalURL must be a string");
  }

  // Alertmanager added notification_reason after webhook protocol version 4
  // was established, so accept its absence for older v4 senders.
  if (
    Object.hasOwn(payload, "notification_reason") &&
    typeof payload.notification_reason !== "string"
  ) {
    errors.push("notification_reason must be a string when provided");
  }

  if (!Array.isArray(payload.alerts)) {
    errors.push("alerts must be an array");
    return errors;
  }

  payload.alerts.forEach((alert, index) => {
    const prefix = `alerts[${index}]`;

    if (!isObject(alert)) {
      errors.push(`${prefix} must be a JSON object`);
      return;
    }

    if (typeof alert.status !== "string" || !ALERT_STATUSES.has(alert.status)) {
      errors.push(`${prefix}.status must be either "firing" or "resolved"`);
    }

    for (const field of ["labels", "annotations"]) {
      if (!isStringMap(alert[field])) {
        errors.push(`${prefix}.${field} must be an object with string values`);
      }
    }

    for (const field of ["startsAt", "endsAt"]) {
      if (!isRfc3339Timestamp(alert[field])) {
        errors.push(`${prefix}.${field} must be a valid RFC3339 timestamp`);
      }
    }

    if (typeof alert.generatorURL !== "string") {
      errors.push(`${prefix}.generatorURL must be a string`);
    }

    if (typeof alert.fingerprint !== "string" || alert.fingerprint.trim() === "") {
      errors.push(`${prefix}.fingerprint must be a non-empty string`);
    }
  });

  return errors;
}

router.post("/webhook", async (request, response) => {
  const errors = validateWebhookPayload(request.body);

  if (errors.length > 0) {
    return response.status(400).json({
      error: "Invalid Alertmanager webhook payload",
      details: errors,
    });
  }

  const processedAlerts = await persistAlertmanagerPayload(request.body);

  return response.status(200).json({
    message: "Alertmanager webhook received",
    receivedAlerts: processedAlerts,
    groupKey: request.body.groupKey,
  });
});

export default router;
