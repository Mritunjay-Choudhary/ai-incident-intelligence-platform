import { invalid, page, paged, safeText, uuid } from "./shared.js";

const incident = { select: { id: true, title: true } };
const rootCauseAnalysis = { select: { evidenceAnalysis: { select: { context: { select: { incident } } } } } };
const plan = { select: { rootCauseAnalysis } };
const execution = { select: { plan, action: true } };

function link(plan) {
  const { id, title } = plan.rootCauseAnalysis.evidenceAnalysis.context.incident;
  return { incidentId: id, incidentTitle: safeText(title) };
}

function code(value) {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? safeText(value, 64) : "UNKNOWN";
}

function planView(row, now) {
  const { limitations, recommendations } = row.result ?? {};
  return {
    ...link(row), id: row.id, rootCauseAnalysisId: row.rootCauseAnalysisId,
    assessmentMode: row.rootCauseAnalysis.assessmentMode, memoryId: row.rootCauseAnalysis.memoryId,
    engineVersion: safeText(row.engineVersion), catalogVersion: safeText(row.catalogVersion),
    policyVersion: safeText(row.policyVersion), createdAt: row.createdAt,
    limitations: Array.isArray(limitations) ? limitations.slice(0, 32).map(code) : [],
    recommendations: Array.isArray(recommendations) ? recommendations.slice(0, 20).map(item => ({
      actionType: code(item?.actionType), kind: code(item?.kind), support: code(item?.support),
      priority: Number.isFinite(item?.priority) ? item.priority : null,
      expired: !(typeof item?.expiresAt === "string" && Date.parse(item.expiresAt) > now),
      expiresAt: typeof item?.expiresAt === "string" && Number.isFinite(Date.parse(item.expiresAt))
        ? new Date(item.expiresAt).toISOString() : null,
    })) : [],
  };
}

function recovery(data) {
  return data?.recovery?.status ? code(data.recovery.status) : null;
}

function executionView({ plan, policyVersion, outcome, ...fields }) {
  return { ...link(plan), ...fields, policyVersion: safeText(policyVersion), recovery: recovery(outcome) };
}

function auditView(row) {
  return {
    ...link(row.execution.plan), id: String(row.id), executionId: row.executionId,
    action: row.execution.action, at: row.at, type: code(row.type), recovery: recovery(row.details),
  };
}

export function registerHistory(router, prisma, clock) {
  function register(path, model, select, timestamp, filter, project) {
    router.get(path, async (req, res) => {
      const paging = page(req, path === "/audit" ? ["incidentId", "executionId"] : ["incidentId"]);
      const { incidentId, executionId } = req.query;
      const where = incidentId ? filter({
        rootCauseAnalysis: { evidenceAnalysis: { context: { incidentId: uuid(incidentId) } } },
      }) : {};
      if (executionId) {
        if (!/^[a-f0-9]{64}$/.test(executionId)) invalid();
        where.executionId = executionId;
      }
      const [rows, total] = await prisma.$transaction([
        model.findMany({
          where, select, orderBy: [{ [timestamp]: "desc" }, { id: "desc" }],
          skip: paging.skip, take: paging.take,
        }),
        model.count({ where }),
      ], { isolationLevel: "RepeatableRead" });
      res.json(paged(rows.map(project), total, paging));
    });
  }
  register("/plans", prisma.incidentRemediationPlan, {
    rootCauseAnalysis: { select: { ...rootCauseAnalysis.select, assessmentMode: true, memoryId: true } },
    id: true, rootCauseAnalysisId: true, engineVersion: true, catalogVersion: true,
    policyVersion: true, createdAt: true, result: true,
  }, "createdAt", plan => plan, row => planView(row, clock()));
  register("/executions", prisma.incidentRemediationExecution, {
    plan, id: true, planId: true, policyVersion: true, state: true, requestedAt: true, approvedAt: true,
    expiresAt: true, updatedAt: true, action: true, target: true, outcome: true,
  }, "requestedAt", plan => ({ plan }), executionView);
  register("/audit", prisma.incidentRemediationExecutionEvent, {
    execution, id: true, executionId: true, type: true, at: true, details: true,
  }, "at", plan => ({ execution: { plan } }), auditView);

  router.get("/incidents/:incidentId/timeline", async (req, res) => {
    const paging = page(req);
    const rows = await timeline(prisma, req.params.incidentId, paging);
    const events = rows.filter(row => row.id).map(({ id, at, type, description }) =>
      ({ id, at, type, description: safeText(description) }));
    res.json(paged(events, rows[0].total, paging));
  });
}

// Page across event types in one database snapshot. Project only display
// fields. An empty page still returns the total via the left join.
function timeline(prisma, id, { skip, take }) {
  return prisma.$queryRaw`
    WITH focus AS (SELECT id, "startedAt", "resolvedAt" FROM "Incident" WHERE id = ${id}::uuid),
    snapshots AS (
      SELECT c.id, c."collectionId", c."capturedAt", c.status FROM "IncidentContext" c
      JOIN focus f ON f.id = c."incidentId"
    ), analyses AS (
      SELECT a.id, a."createdAt", a."processorVersion" FROM "IncidentEvidenceAnalysis" a
      JOIN snapshots s USING ("collectionId")
    ), reports AS (
      SELECT r.id, r."createdAt", r."promptVersion", r."assessmentMode" FROM "IncidentRootCauseAnalysis" r
      JOIN analyses a ON a.id = r."evidenceAnalysisId"
    ), plans AS (
      SELECT p.id, p."createdAt", p."engineVersion" FROM "IncidentRemediationPlan" p
      JOIN reports r ON r.id = p."rootCauseAnalysisId"
    ), events(id, at, type, description) AS (
      SELECT 'start-' || id, "startedAt", 'INCIDENT', 'Incident started' FROM focus
      UNION ALL SELECT 'end-' || id, "resolvedAt", 'INCIDENT', 'Incident resolved' FROM focus WHERE "resolvedAt" IS NOT NULL
      UNION ALL SELECT 'alert-' || e.id, e."receivedAt", 'ALERT', e.status || ' ' || left(a."alertName", 120)
        FROM "AlertEvent" e JOIN "Alert" a ON a.id = e."alertId"
        JOIN "IncidentAlert" l ON l."alertId" = a.id JOIN focus f ON f.id = l."incidentId"
      UNION ALL SELECT 'snapshot-' || id, "capturedAt", 'CONTEXT', 'Evidence snapshot · ' || status FROM snapshots
      UNION ALL SELECT 'analysis-' || id, "createdAt", 'ANALYSIS', 'Evidence processor · ' || "processorVersion" FROM analyses
      UNION ALL SELECT 'search-' || s."requestId", s."createdAt", 'RETRIEVAL', 'Memory search · ' || s.classification
        FROM "IncidentMemorySearch" s JOIN analyses a ON a.id = s."queryAnalysisId"
      UNION ALL SELECT 'report-' || id, "createdAt", 'RCA', 'RCA · ' || "assessmentMode" || ' · ' || "promptVersion" FROM reports
      UNION ALL SELECT 'memory-' || m.id, m."verifiedAt", 'MEMORY', 'Verified recovery recorded in incident memory'
        FROM "IncidentMemory" m JOIN focus f ON f.id = m."incidentId"
      UNION ALL SELECT 'invalid-' || m.id, i.at, 'MEMORY', 'Incident memory invalidated'
        FROM "IncidentMemory" m JOIN focus f ON f.id = m."incidentId" JOIN "IncidentMemoryInvalidation" i ON i."memoryId" = m.id
      UNION ALL SELECT 'plan-' || id, "createdAt", 'PLAN', 'Remediation plan · ' || "engineVersion" FROM plans
      UNION ALL SELECT 'event-' || e.id, e.at, 'EXECUTION', e.type || ' · ' || x.action
        FROM "IncidentRemediationExecutionEvent" e JOIN "IncidentRemediationExecution" x ON x.id = e."executionId"
        JOIN plans p ON p.id = x."planId"
    )
    SELECT * FROM (SELECT count(*)::int AS total FROM events) counts
    LEFT JOIN (SELECT * FROM events ORDER BY at DESC, id DESC LIMIT ${take} OFFSET ${skip}) batch ON true
    ORDER BY at DESC, id DESC`;
}
