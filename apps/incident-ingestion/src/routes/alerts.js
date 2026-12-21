import express from "express";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;
const maxAlerts = 25;
const ALERT_STATUSES = new Set(["firing", "resolved"]);
const RFC3339_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringMap(value) {
  return isObject(value) && Object.entries(value).every(([key, item]) =>
    !key.includes("\0") && typeof item === "string" && !item.includes("\0"));
}

function boundedIdentifier(value, maxBytes) {
  return typeof value === "string" && value.trim() !== "" &&
    Buffer.byteLength(value) <= maxBytes && !/[\x00-\x1f\x7f]/.test(value);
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

  if (!boundedIdentifier(payload.groupKey, 768)) {
    errors.push("groupKey must be a non-empty string of at most 768 bytes");
  }

  if (!Number.isSafeInteger(payload.truncatedAlerts) || payload.truncatedAlerts < 0) {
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

  if (!Array.isArray(payload.alerts) || payload.alerts.length > maxAlerts) {
    errors.push("alerts must be an array of at most 25 alerts");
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

    if (!boundedIdentifier(alert.fingerprint, 128)) {
      errors.push(`${prefix}.fingerprint must be a non-empty string of at most 128 bytes`);
    }
  });

  return errors;
}

function credentials({ ALERTMANAGER_WEBHOOK_TOKEN: token, ALERTMANAGER_WEBHOOK_TOKEN_FILE: file }) {
  if (token !== undefined && file !== undefined) return null;
  if (file !== undefined) {
    try {
      token = readFileSync(file, "utf8").replace(/\r?\n$/, "");
    } catch {
      return null;
    }
  }
  return tokenPattern.test(token ?? "") ? Buffer.from("Bearer " + token) : null;
}

export function alertsRouter(persist, env = process.env, clock = Date.now) {
  const router = express.Router({ strict: true, caseSensitive: true });
  const expected = credentials(env);
  const localDevelopment = env.NODE_ENV !== "production" &&
    env.ALERTMANAGER_WEBHOOK_TOKEN === undefined && env.ALERTMANAGER_WEBHOOK_TOKEN_FILE === undefined;
  let windowEnd = 0;
  let attempts = 0;
  let inFlight = 0;

  router.post("/webhook", (req, res, next) => {
    if (req.get("origin") || req.get("sec-fetch-site")) {
      return res.status(403).json({ error: "Webhook access denied" });
    }
    if (!expected && !localDevelopment) {
      return res.status(503).json({ error: "Webhook unavailable" });
    }
    const supplied = Buffer.from(req.get("authorization") ?? "");
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
    if (expected ? supplied.length !== expected.length || !timingSafeEqual(supplied, expected) : !loopback) {
      return res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "Webhook access denied" });
    }
    if (req.originalUrl.includes("?") || !req.is("application/json")) {
      return res.status(400).json({ error: "Invalid webhook request" });
    }
    const now = clock();
    if (now >= windowEnd) {
      windowEnd = now + 60_000;
      attempts = 0;
    }
    if (attempts >= 120 || inFlight >= 8) {
      return res.set("Retry-After", "10").status(429).json({ error: "Webhook capacity exceeded" });
    }
    attempts++;
    next();
  }, express.json({ limit: "100kb", inflate: false }), async (req, res) => {
    const errors = validateWebhookPayload(req.body);
    if (errors.length > 0) {
      return res.status(400).json({ error: "Invalid Alertmanager webhook payload", details: errors });
    }

    // Check again after parsing, since multiple bodies can finish together.
    if (inFlight >= 8) {
      return res.set("Retry-After", "10").status(429).json({ error: "Webhook capacity exceeded" });
    }
    inFlight++;
    try {
      const receivedAlerts = await persist(req.body);
      return res.json({ message: "Alertmanager webhook received", receivedAlerts, groupKey: req.body.groupKey });
    } finally {
      inFlight--;
    }
  });

  router.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const status = [400, 413, 415].includes(error.status) ? error.status : 500;
    if (status === 500) console.error("Alertmanager webhook processing failed");
    res.status(status).json({ error: status === 500 ? "Webhook unavailable" : "Invalid webhook body" });
  });
  return router;
}
