import { ACTION_CATALOG } from "../remediation/catalog.js";
import { EXECUTION_POLICY, executionIdPattern, RemediationError, requireBinding } from "../remediation/executionPolicy.js";
import { remediationExecutions } from "../remediation/executions.js";
import { invalid, isUuid, query, safeText } from "./shared.js";

function exactBody(body, keys) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== keys.length || !keys.every(key => Object.hasOwn(body, key))) invalid();
}

function code(value) {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? safeText(value, 64) : null;
}

function evidenceView(ref) {
  const { source, pointer, collectionId, evidenceAnalysisId, rcaEvidenceId } = ref ?? {};
  if (!["metrics", "logs", "traces"].includes(source) || !isUuid(collectionId) || !isUuid(evidenceAnalysisId) ||
      typeof pointer !== "string" || pointer.length > 160 || !pointer.startsWith("/" + source + "Data/") ||
      !/^\/\w+Data\/(?:queries|entries|traces)\/\d+(?:\/(?:series|samples|spans)\/\d+)*$/.test(pointer) ||
      !(rcaEvidenceId === null || (typeof rcaEvidenceId === "string" && /^E\d{1,8}$/.test(rcaEvidenceId)))) {
    throw new RemediationError("INVALID_EVIDENCE_REFERENCE");
  }
  return { source, pointer, collectionId, evidenceAnalysisId, rcaEvidenceId };
}

// Only return the validated policy, catalog copy and reference metadata.
// Stored telemetry, raw event details, receipts and credentials stay server-side.
async function details(prisma, row) {
  requireBinding(row, row.profile);
  const plan = await prisma.incidentRemediationPlan.findUnique({
    where: { id: row.planId },
    select: {
      inputHash: true, rootCauseAnalysisId: true, result: true,
      rootCauseAnalysis: { select: { evidenceAnalysis: { select: { context: { select: { incidentId: true } } } } } },
    },
  });
  if (plan?.inputHash !== row.planInputHash) throw new RemediationError("PLAN_IDENTITY_CHANGED");
  const { recommendations, limitations } = plan.result ?? {};
  const refs = Array.isArray(recommendations) &&
    recommendations.find(item => item?.actionType === row.action)?.evidenceReferences;
  if (!Array.isArray(refs) || !refs.length || refs.length > 4 || !Array.isArray(limitations)) {
    throw new RemediationError("INVALID_EVIDENCE_REFERENCE");
  }
  const { risk, rationale } = ACTION_CATALOG[row.action];
  const recovery = row.outcome?.recovery;
  const { id, planId, action, target, profile, policyVersion, planInputHash, faultRevision, simulatorInstance,
    approvalDigest, version, requestedAt, approvedAt, expiresAt, dispatchDeadline, approvalExpired, state,
    auditTruncated } = row;
  return {
    id, planId, action, target, profile, policyVersion, policy: EXECUTION_POLICY, planInputHash, faultRevision,
    simulatorInstance, approvalDigest, version, requestedAt, approvedAt, expiresAt, dispatchDeadline, approvalExpired,
    state, risk, rationale, auditTruncated, rootCauseAnalysisId: plan.rootCauseAnalysisId,
    incidentId: plan.rootCauseAnalysis.evidenceAnalysis.context.incidentId,
    requestedBy: safeText(row.requestedBy, 64), approvedBy: row.approvedBy && safeText(row.approvedBy, 64),
    limitations: limitations.slice(0, 32).map(code), evidence: refs.map(evidenceView),
    application: code(row.outcome?.application), code: code(row.outcome?.code),
    recovery: recovery ? {
      status: code(recovery.status),
      ...Object.fromEntries(["at", "windowStart", "value", "requests"]
        .filter(key => Number.isFinite(recovery[key])).map(key => [key, recovery[key]])),
    } : null,
    events: row.events.map(event => ({
      at: event.at, type: code(event.type), operator: safeText(event.operator, 64),
      recovery: code(event.details?.recovery?.status),
    })),
  };
}

function protectedRoute(role, handler) {
  return async (req, res) => {
    const user = res.locals.user;
    if (!user) return res.status(401).json({ code: "AUTHENTICATION_REQUIRED" });
    if (role && user.role !== role) return res.status(403).json({ code: "FORBIDDEN" });
    query(req);
    try {
      const result = await handler(req, user.username);
      res.json(req.method === "GET" ? result : { id: result.id, state: result.state });
    } catch (error) {
      if (!(error instanceof RemediationError)) throw error;
      const status = {
        INVALID_PLAN_ID: 400, UNSUPPORTED_ACTION: 400, INVALID_EXECUTION_ID: 400,
        SELF_APPROVAL: 403, EXECUTION_DISABLED: 403, EXECUTION_UNAVAILABLE: 404, PLAN_UNAVAILABLE: 404,
      }[error.code] ?? 409;
      res.status(status).json({ code: error.code });
    }
  };
}

export function registerManagement(router, prisma, { controller, clock }) {
  const service = remediationExecutions(prisma, controller, clock);
  router.get("/executions/:id", protectedRoute(null, async ({ params }) =>
    details(prisma, await service.status(params.id))));
  router.post("/executions", protectedRoute("operator", ({ body }, actor) => {
    exactBody(body, ["planId", "action"]);
    return service.request(body.planId, body.action, actor);
  }));
  for (const [command, role] of Object.entries({
    approve: "approver", reject: "approver", execute: "operator", reconcile: "operator",
  })) {
    router.post("/executions/:id/" + command, protectedRoute(role, async ({ params, body }, actor) => {
      const execute = command === "execute";
      exactBody(body, execute ? ["approvalDigest", "version", "confirm"] : ["approvalDigest", "version"]);
      const { approvalDigest, version } = body;
      if (typeof approvalDigest !== "string" || !executionIdPattern.test(approvalDigest) ||
          !Number.isSafeInteger(version) || version < 0 || (execute && body.confirm !== true)) invalid();
      const row = command === "approve"
        ? await service.approve(params.id, approvalDigest, actor, version)
        : await service[command](params.id, actor, { approvalDigest, version });
      if (row.version === version) throw new RemediationError("NO_STATE_CHANGE");
      return row;
    }));
  }
}
