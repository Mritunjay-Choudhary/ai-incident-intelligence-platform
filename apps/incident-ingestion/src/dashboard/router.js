import { timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { registerEvidence } from "./evidence.js";
import { registerHistory } from "./history.js";
import { registerMemory } from "./memory.js";
import { registerManagement } from "./management.js";
import { registerSessions } from "./session.js";
import { simulatorControl } from "../remediation/simulatorControl.js";
import { dashboardError, invalid, isUuid, missing, page, paged, query, safeText, uuid } from "./shared.js";

const incidentFields = {
  id: true, title: true, service: true, status: true, severity: true,
  startedAt: true, updatedAt: true, resolvedAt: true, _count: { select: { alerts: true } },
};
const contextFields = {
  id: true, collectionId: true, incidentId: true, capturedAt: true, windowStart: true, windowEnd: true,
  status: true, metricsStatus: true, logsStatus: true, tracesStatus: true,
};

function incidentView({ _count, title, service, ...fields }) {
  return { ...fields, title: safeText(title), service: safeText(service, 80), alertCount: _count.alerts };
}

function authorize(token, now) {
  const expected = typeof token === "string" && /^[\w-]{32,128}$/.test(token)
    ? Buffer.from("Bearer " + token) : null;
  let windowEnd = 0;
  let count = 0;
  return (req, res, next) => {
    res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    const actual = Buffer.from(req.get("authorization") ?? "");
    if (!expected || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      return res.status(403).json({ error: "Dashboard access denied" });
    }
    // Only the Node proxy should be talking to ingestion. It strips browser
    // origin headers and sets its own Authorization header.
    if (req.get("origin") || req.get("sec-fetch-site")) return res.status(403).json({ error: "Dashboard access denied" });
    if (req.originalUrl.length > 2048) invalid();
    const time = now();
    if (time >= windowEnd) {
      windowEnd = time + 60_000;
      count = 0;
    }
    if (count >= 600) return res.set("Retry-After", "60").status(429).json({ error: "Dashboard capacity exceeded" });
    count++;
    next();
  };
}

async function overview(prisma, now) {
  const day = 86_400_000;
  const today = Math.floor(now / day) * day;
  const start = new Date(today - 13 * day);
  const end = new Date(today + day);
  const activeFilter = { status: { in: ["OPEN", "FIRING", "ACKNOWLEDGED"] } };
  // Bucket the timestamps in PostgreSQL. The schema stores UTC timestamps
  // without time zones, so no host-local date conversion is needed.
  const [total, active, criticalActive, resolved, activity, recent] = await prisma.$transaction([
    prisma.incident.count(),
    prisma.incident.count({ where: activeFilter }),
    prisma.incident.count({ where: { ...activeFilter, severity: "CRITICAL" } }),
    prisma.incident.count({ where: { status: "RESOLVED" } }),
    prisma.$queryRaw`
      WITH days AS (
        SELECT generate_series(${start}::timestamp, ${end}::timestamp - interval '1 day', interval '1 day') AS day
      ), events AS (
        SELECT "startedAt"::date AS day, 1 AS started, 0 AS resolved FROM "Incident"
        WHERE "startedAt" >= ${start} AND "startedAt" < ${end}
        UNION ALL
        SELECT "resolvedAt"::date, 0, 1 FROM "Incident"
        WHERE "resolvedAt" >= ${start} AND "resolvedAt" < ${end}
      )
      SELECT to_char(days.day, 'YYYY-MM-DD') AS date,
        coalesce(sum(started), 0)::int AS started, coalesce(sum(resolved), 0)::int AS resolved
      FROM days LEFT JOIN events USING (day) GROUP BY days.day ORDER BY days.day`,
    prisma.incident.findMany({
      select: incidentFields, take: 6, orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    }),
  ], { isolationLevel: "RepeatableRead" });
  return { total, active, criticalActive, resolved, activity, recent: recent.map(incidentView) };
}

function filters(req) {
  const { status, severity, service, q, sort = "startedAt", order = "desc" } = req.query;
  const where = {};
  if (status) {
    if (!["OPEN", "FIRING", "ACKNOWLEDGED", "RESOLVED", "CLOSED"].includes(status)) invalid();
    where.status = status;
  }
  if (severity) {
    if (!["CRITICAL", "HIGH", "MEDIUM", "LOW"].includes(severity)) invalid();
    where.severity = severity;
  }
  if (service) where.service = service;
  if (q) {
    const search = { contains: q.trim().replace(/[\\%_]/g, "\\$&"), mode: "insensitive" };
    where.OR = [{ title: search }, { service: search }];
    if (isUuid(q)) where.OR.push({ id: q });
  }
  if (!["startedAt", "updatedAt", "severity"].includes(sort) || !["asc", "desc"].includes(order)) invalid();
  // PostgreSQL enum order starts with CRITICAL.
  const direction = sort === "severity" ? (order === "desc" ? "asc" : "desc") : order;
  return { where, orderBy: [{ [sort]: direction }, { id: order }] };
}

export function dashboardRouter(prisma, {
  token = process.env.DASHBOARD_TOKEN, clock = Date.now, sessionClock = Date.now,
  users = process.env.DASHBOARD_USERS ?? "",
  mutationsEnabled = process.env.DASHBOARD_MUTATIONS_ENABLED === "true", controller,
  requireAccounts = process.env.NODE_ENV === "production" && process.env.DASHBOARD_ALLOW_ANONYMOUS_READS !== "true",
} = {}) {
  const router = Router({ strict: true, caseSensitive: true });
  router.use(authorize(token, sessionClock));
  try {
    controller ??= mutationsEnabled ? simulatorControl() : { enabled: false };
  } catch {
    router.use((_req, res) => res.status(503).json({ code: "DASHBOARD_AUTH_MISCONFIGURED" }));
    router.use(dashboardError);
    return router;
  }
  registerSessions(router, { users, mutationsEnabled, controller, sessionClock, requireAccounts });
  registerManagement(router, prisma, { controller, clock });
  for (const name of ["incidentId", "collectionId", "analysisId", "reportId"]) {
    router.param(name, (_req, _res, next, value) => { uuid(value); next(); });
  }
  router.get("/overview", async (req, res) => {
    query(req);
    res.json(await overview(prisma, clock()));
  });
  router.get("/incidents", async (req, res) => {
    const paging = page(req, ["status", "severity", "service", "q", "sort", "order"]);
    const { where, orderBy } = filters(req);
    const [rows, count] = await prisma.$transaction([
      prisma.incident.findMany({ where, orderBy, select: incidentFields, skip: paging.skip, take: paging.take }),
      prisma.incident.count({ where }),
    ], { isolationLevel: "RepeatableRead" });
    res.json(paged(rows.map(incidentView), count, paging));
  });
  router.get("/incidents/:incidentId", async (req, res) => {
    query(req);
    const row = await prisma.incident.findUnique({ where: { id: req.params.incidentId }, select: incidentFields });
    if (!row) missing();
    res.json(incidentView(row));
  });
  router.get("/incidents/:incidentId/alerts", async (req, res) => {
    const paging = page(req);
    const where = { incidents: { some: { incidentId: req.params.incidentId } } };
    const [rows, count] = await prisma.$transaction([
      prisma.alert.findMany({
        where, orderBy: [{ startsAt: "desc" }, { id: "desc" }], skip: paging.skip, take: paging.take,
        select: { id: true, alertName: true, currentStatus: true, startsAt: true, endsAt: true },
      }),
      prisma.alert.count({ where }),
    ], { isolationLevel: "RepeatableRead" });
    res.json(paged(rows.map(row => ({ ...row, alertName: safeText(row.alertName) })), count, paging));
  });
  router.get("/incidents/:incidentId/contexts", async (req, res) => {
    const paging = page(req);
    const where = { incidentId: req.params.incidentId };
    const [rows, count] = await prisma.$transaction([
      prisma.incidentContext.findMany({
        where, orderBy: [{ capturedAt: "desc" }, { id: "desc" }], select: contextFields,
        skip: paging.skip, take: paging.take,
      }),
      prisma.incidentContext.count({ where }),
    ], { isolationLevel: "RepeatableRead" });
    res.json(paged(rows, count, paging));
  });
  registerEvidence(router, prisma);
  registerHistory(router, prisma, clock);
  registerMemory(router, prisma);
  router.use(missing);
  router.use(dashboardError);
  return router;
}
