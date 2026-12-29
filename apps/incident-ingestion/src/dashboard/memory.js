import { ACTION_CATALOG } from "../remediation/catalog.js";
import { isUuid, missing, page, paged, query } from "./shared.js";

const actions = ["PROPOSE_DISABLE_SIMULATED_ERROR", "PROPOSE_DISABLE_SIMULATED_LATENCY"];
const classifications = ["EXACT_MATCH", "SIMILAR_MATCH", "NO_MATCH"];
const reasons = [
  "INVALIDATED", "INCOMPATIBLE_VERSION", "INCOMPATIBLE_ORIGIN", "INCOMPATIBLE_EMBEDDING", "UNVERIFIED",
  "SELF_MATCH", "CONFLICTING_SYMPTOM", "CONFLICTING_DESCRIPTION", "LOW_SUPPORT", "OUTSIDE_TOP_K",
  "NO_CORROBORATED_FINGERPRINT", "NO_COMPATIBLE_MATCH", "EMPTY_MEMORY", "INVALID_EVIDENCE",
  "INELIGIBLE_INCIDENT", "SUPERSEDED", "EVIDENCE_CHANGED", "CONFLICTING_EVIDENCE", "NO_SUPPORTED_SYMPTOM",
  "RETRIES_EXHAUSTED", "MEMORY_DISABLED", "RETRIEVAL_FAILED",
];
const code = (value, allowed = reasons) => value == null ? null : allowed.includes(value) ? value : "UNKNOWN";
const number = (value, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  Number.isFinite(value) && value >= min && value <= max ? value : null;

function memoryView(row) {
  const action = code(row.action, actions);
  // Only show historical validation steps if they still match trusted catalog text.
  const validation = ACTION_CATALOG[action]?.validationCriteria ?? [];
  return {
    id: row.id, incidentId: row.incidentId, verifiedAt: row.verifiedAt, action,
    metric: code(row.metric, ["5xx_per_second", "p95_seconds"]),
    before: number(row.before), after: number(row.after), threshold: number(row.threshold),
    requests: number(row.requests), invalidated: row.invalidated, embedding: row.embedding ?? "UNKNOWN",
    sources: ["metrics", "logs", "traces"].filter(source => Array.isArray(row.sources) && row.sources.includes(source)),
    validation: validation.filter(step => Array.isArray(row.validation) && row.validation.includes(step)),
  };
}

// Count global outcomes independently of search terms and pagination. Only a
// completed, zero-attempt reuse counts, even when many searches matched exactly.
async function list(prisma, term, { take, skip }) {
  return prisma.$queryRaw`
    WITH matching AS (
      SELECT m.id, m."verifiedAt" FROM "IncidentMemory" m
      WHERE strpos(lower(concat_ws(' ', m.id, m."incidentId", m.service, m.action,
        replace(m.action, '_', ' '), m.symptoms->>'metric', m.symptoms->>'route',
        m.findings->'sources')), ${term}) > 0
    ), batch AS (
      SELECT * FROM matching ORDER BY "verifiedAt" DESC, id DESC LIMIT ${take} OFFSET ${skip}
    ), stats AS (
      SELECT (SELECT count(*)::int FROM matching) total,
        (SELECT count(*)::int FROM "IncidentMemory") records,
        (SELECT count(*)::int FROM "IncidentMemoryInvalidation") invalidations,
        count(*) FILTER (WHERE classification = 'EXACT_MATCH')::int exact,
        count(*) FILTER (WHERE classification = 'SIMILAR_MATCH')::int AS "similar",
        count(*) FILTER (WHERE classification = 'NO_MATCH')::int none,
        (SELECT count(DISTINCT "memorySearchId")::int FROM "IncidentRootCauseAnalysis"
          WHERE state = 'COMPLETED' AND "assessmentMode" = 'REUSED' AND attempts = 0) avoided
      FROM "IncidentMemorySearch"
    )
    SELECT stats.*, m.id, m."incidentId", m."verifiedAt", m.action, m.symptoms->>'metric' AS metric,
      m.symptoms->'threshold' AS threshold, m.findings->'sources' AS sources,
      m.findings#>'{before,value}' AS "before", m.recovery#>'{after,value}' AS "after",
      m.recovery#>'{after,requests}' AS requests, m.procedure->'validation' AS validation,
      i."memoryId" IS NOT NULL AS invalidated,
      (SELECT e.state::text FROM "IncidentMemoryEmbedding" e WHERE e."memoryId" = m.id
        ORDER BY e.version DESC LIMIT 1) AS embedding
    FROM stats LEFT JOIN batch ON true LEFT JOIN "IncidentMemory" m ON m.id = batch.id
      LEFT JOIN "IncidentMemoryInvalidation" i ON i."memoryId" = m.id
    ORDER BY m."verifiedAt" DESC, m.id DESC`;
}

function searchView(row) {
  const candidates = Array.isArray(row.candidates) ? row.candidates.slice(0, 64) : [];
  return {
    id: row.id, createdAt: row.createdAt, classification: code(row.classification, classifications),
    reason: code(row.reason), vectorStatus: code(row.vectorStatus,
      ["READY", "NOT_REQUESTED", "MODEL_UNAVAILABLE", "EMBEDDING_FAILED"]),
    mode: row.mode, memoryId: row.memoryId,
    candidates: candidates.filter(c => isUuid(c?.id)).map(c => ({
      id: c.id, score: number(c.score, 0, 1), lexical: number(c.lexical, 0, 1),
      cosine: number(c.cosine, -1, 1), fingerprint: c.fingerprint === true,
      classification: code(c.classification, classifications),
      rejection: code(c.rejection), reuseRejection: code(c.reuseRejection),
    })),
  };
}

// Only the completed successor stage identifies a search's actual RCA. A
// fallback FRESH assessment deliberately has no memory foreign key of its own.
async function searches(prisma, incidentId) {
  return prisma.$queryRaw`
    SELECT recent.*, report."assessmentMode" AS mode, report."memoryId"
    FROM "Incident" i
    LEFT JOIN LATERAL (
      SELECT s."requestId" AS id, s."createdAt", s.classification, s.reason, s."vectorStatus",
        s.candidates, s."queryAnalysisId"
      FROM "IncidentMemorySearch" s
      JOIN "IncidentEvidenceAnalysis" a ON a.id = s."queryAnalysisId"
      JOIN "IncidentContext" c ON c."collectionId" = a."collectionId"
      WHERE c."incidentId" = i.id ORDER BY s."createdAt" DESC, s."requestId" DESC LIMIT 10
    ) recent ON true
    LEFT JOIN LATERAL (
      SELECT r."assessmentMode", r."memoryId" FROM "IncidentPipelineStage" p
      JOIN "IncidentRootCauseAnalysis" r ON r.id = p."resultId" AND r."evidenceAnalysisId" = p."inputId"
      WHERE p."incidentId" = i.id AND p.kind = 'RCA' AND p."inputId" = recent."queryAnalysisId"
        AND p.configuration->>'searchId' = recent.id::text AND p.state = 'COMPLETED'
        AND r.state = 'COMPLETED' AND (r."memorySearchId" = recent.id OR r."assessmentMode" = 'FRESH')
      ORDER BY p."createdAt" DESC, p.id DESC LIMIT 1
    ) report ON true
    WHERE i.id = ${incidentId}::uuid ORDER BY recent."createdAt" DESC, recent.id DESC`;
}

export function registerMemory(router, prisma) {
  router.get("/memory", async (req, res) => {
    const paging = page(req, ["q"]);
    const rows = await list(prisma, req.query.q?.trim().toLowerCase() ?? "", paging);
    const { total, records, invalidations, exact, similar, none, avoided } = rows[0];
    res.json({
      ...paged(rows.filter(row => row.id).map(memoryView), total, paging),
      stats: { active: records - invalidations, invalidated: invalidations, exact, similar, none, avoided },
    });
  });
  router.get("/incidents/:incidentId/memory", async (req, res) => {
    query(req);
    const rows = await searches(prisma, req.params.incidentId);
    if (!rows.length) missing();
    res.json({ searches: rows.filter(row => row.id).map(searchView) });
  });
}
