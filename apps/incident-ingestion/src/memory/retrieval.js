import { randomUUID } from "node:crypto";
import { digest } from "../analysis/identity.js";
import { ENGINE_VERSION, POLICY_VERSION } from "../remediation/catalog.js";
import { INPUT_VERSION, SCHEMA_VERSION } from "../rca/contracts.js";
import { isUuid } from "../analysis/process.js";
import { compatibleMemory, embeddingVersion } from "./verified.js";
import { queryEvidence } from "./evidence.js";
import { dimensions, documents, localEmbed, model, origin, provider, trustedKind, vectorLiteral } from "./space.js";

export const retrieverVersion = "hybrid-1";
const prompts = {
  error: "Server errors on POST payment requests, rising HTTP 5xx rate",
  latency: "Increased p95 response time on POST payment requests, slow checkout",
};
const noMatch = reason => ({ classification: "NO_MATCH", reason, matches: [] });
const transaction = { isolationLevel: "RepeatableRead", timeout: 8000, maxWait: 3000 };

// Exact cosine scan. Keep invalid candidates in a separate bounded audit sample so
// they cannot crowd valid matches out of the shortlist. Never mix vector spaces.
async function shortlist(tx, scope, query, text, vector) {
  const terms = [...new Set(text.toLowerCase().match(/[a-z0-9]{2,32}/g) ?? [])].slice(0, 32).join(" | ");
  return tx.$queryRaw`
    WITH pool AS (
      SELECT m.id, m."verifiedAt", m.fingerprint = ${query.fingerprint}::text AS fingerprint,
        m.symptoms->>'metric' AS metric,
        CASE WHEN m.action = 'PROPOSE_DISABLE_SIMULATED_ERROR' THEN ${documents.error}::text
             ELSE ${documents.latency}::text END AS document,
        e.state, e.model, e.provider, e.dimensions, e.embedding,
        CASE
          WHEN i."memoryId" IS NOT NULL THEN 'INVALIDATED'
          WHEN m."schemaVersion" <> ${scope.schemaVersion} OR m."fingerprintVersion" <> ${scope.fingerprintVersion}
            OR m."policyVersion" <> ${scope.policyVersion} OR m."catalogVersion" <> ${scope.catalogVersion}
            THEN 'INCOMPATIBLE_VERSION'
          WHEN p."engineVersion" <> ${ENGINE_VERSION} OR p."policyVersion" <> ${POLICY_VERSION}
            OR p."catalogVersion" <> m."catalogVersion" OR p."executionAllowed"
            OR r."inputVersion" <> ${INPUT_VERSION} OR r."schemaVersion" <> ${SCHEMA_VERSION}
            THEN 'INCOMPATIBLE_ORIGIN'
          WHEN r.state <> 'COMPLETED' THEN 'UNVERIFIED'
          WHEN m."incidentId" = ${query.incidentId}::uuid THEN 'SELF_MATCH'
          WHEN e.version IS NULL OR e."inputHash" <> m."contentHash" OR
            (e.state = 'READY' AND (e.provider <> ${provider} OR e.model <> ${model} OR e.dimensions <> ${dimensions}))
            THEN 'INCOMPATIBLE_EMBEDDING'
        END AS excluded
      FROM "IncidentMemory" m
      JOIN "IncidentRemediationPlan" p ON p.id = m."planId"
      JOIN "IncidentRootCauseAnalysis" r ON r.id = m."rootCauseAnalysisId"
      LEFT JOIN "IncidentMemoryInvalidation" i ON i."memoryId" = m.id
      LEFT JOIN "IncidentMemoryEmbedding" e ON e."memoryId" = m.id AND e.version = ${embeddingVersion}
      WHERE m.service = ${scope.service} AND m.profile = ${scope.profile}
    ), channels AS (
      SELECT id, "verifiedAt", coalesce(fingerprint, false) AS fingerprint, state, model, provider, dimensions,
        ts_rank_cd(to_tsvector('english', document), to_tsquery('english', ${terms}), 32)::float8 AS lexical,
        CASE WHEN excluded IS NULL AND state = 'READY' AND vector_norm(embedding) > 0
          THEN 1 - (embedding <=> ${vector}::vector(384)) END AS cosine,
        coalesce(excluded, CASE WHEN metric <> ${query.kind === "error" ? "5xx_per_second" : "p95_seconds"}
          THEN 'CONFLICTING_SYMPTOM' END) AS rejection
      FROM pool
    ), scored AS (
      SELECT *, (CASE WHEN fingerprint THEN 0.5 ELSE 0 END +
        0.2 * lexical + 0.3 * greatest(0, least(1, coalesce(cosine, 0))))::float8 AS score
      FROM channels
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY rejection IS NULL ORDER BY score DESC, "verifiedAt" DESC, id) AS pos
      FROM scored
    )
    SELECT id, fingerprint, state::text, model, provider, dimensions, lexical, cosine, rejection, score
    FROM ranked WHERE pos <= 32 ORDER BY score DESC, "verifiedAt" DESC, id`;
}

async function decide(tx, scope, query, text, vector, topK) {
  if (query.reason) return { ...noMatch(query.reason), candidates: [] };
  const rows = await shortlist(tx, scope, query, text, vector);
  const memories = await tx.incidentMemory.findMany({
    where: { ...scope, id: { in: rows.filter(r => !r.rejection).map(r => r.id) } }, include: origin,
  });
  const byId = new Map(memories.map(m => [m.id, m]));
  const matches = [];
  // Shared words such as "payment" and "checkout" can score well for both
  // symptoms. A search hint contradicting the telemetry must not select either.
  const contradicts = query.kind === "error"
    ? /\b(latency|p95|slow|delays?)\b/i.test(text)
    : /\b(5xx|5\d\d|errors?|failures?|failed)\b/i.test(text);
  for (const row of rows) {
    if (row.rejection) continue;
    const memory = byId.get(row.id);
    if (trustedKind(memory) !== query.kind) row.rejection = "UNVERIFIED";
    else if (contradicts) row.rejection = "CONFLICTING_DESCRIPTION";
    else if (!row.fingerprint && !(row.cosine >= 0.4 || row.lexical >= 0.15)) row.rejection = "LOW_SUPPORT";
    else if (matches.length >= topK) row.rejection = "OUTSIDE_TOP_K";
    else {
      const reuseEligible = row.fingerprint && query.corroborated;
      row.classification = reuseEligible ? "EXACT_MATCH" : "SIMILAR_MATCH";
      row.rank = matches.length + 1;
      row.reuseRejection = reuseEligible ? null : "NO_CORROBORATED_FINGERPRINT";
      matches.push({
        memoryId: row.id, incidentId: memory.incidentId, action: memory.action, classification: row.classification,
        reuseEligible, rank: row.rank, score: row.score, fingerprint: row.fingerprint, lexical: row.lexical, cosine: row.cosine,
      });
    }
  }
  const classification = matches[0]?.classification ?? "NO_MATCH";
  const reason = matches.length ? null : rows.length ? "NO_COMPATIBLE_MATCH" : "EMPTY_MEMORY";
  return { matches, candidates: rows, classification, reason };
}

export async function retrieveMemory(prisma, queryAnalysisId, {
  enabled = false, profile = "local", topK = 3, description, embed = localEmbed, clock = Date.now,
} = {}, handoff, abstain) {
  if (enabled !== true) return noMatch("DISABLED");
  if (!isUuid(queryAnalysisId) || !Number.isInteger(topK) || topK < 1 || topK > 10 ||
      (description !== undefined && (typeof description !== "string" || !/^[ a-zA-Z0-9.,'-]{1,256}$/.test(description) ||
        !/[a-z]{2}/i.test(description)))) return noMatch("INVALID_QUERY");
  const scope = compatibleMemory(profile);
  const requestId = randomUUID();
  let publishing = false;
  async function publish(tx, queryHash, vectorStatus, { candidates, ...result }) {
    publishing = true;
    const identity = { requestId, queryAnalysisId, queryHash, retrieverVersion };
    await tx.incidentMemorySearch.create({ data: {
      ...identity, profile, embeddingVersion, provider, model, vectorStatus, topK, candidates,
      classification: result.classification, reason: result.reason,
    } });
    if (result.matches.length) await tx.incidentMemoryRetrieval.createMany({
      data: result.matches.map(({ memoryId, rank, score, cosine }) => ({
        ...identity, memoryId, rank, score, embeddingVersion: cosine === null ? null : embeddingVersion,
      })),
    });
    const decision = { requestId, ...result, vectorStatus };
    await handoff?.(tx, decision);
    return decision;
  }
  const fallback = reason => prisma.$transaction(tx => publish(tx,
    digest({ queryAnalysisId, profile, topK, retrieverVersion, reason }), "NOT_REQUESTED",
    { ...noMatch(reason), candidates: [] }), transaction);
  if (abstain && handoff) return fallback(abstain);
  try {
    const initial = await prisma.$transaction(tx => queryEvidence(tx, queryAnalysisId, clock()), transaction);
    const text = description ?? prompts[initial.kind] ?? "";
    let vector = null, vectorStatus = "NOT_REQUESTED";
    if (!initial.reason && await prisma.incidentMemoryEmbedding.findFirst({
      where: { memory: scope, version: embeddingVersion, state: "READY", provider, model, dimensions },
      select: { memoryId: true },
    })) {
      try {
        vector = vectorLiteral(await embed(text));
        vectorStatus = "READY";
      } catch (error) {
        vectorStatus = error?.code === "MODEL_UNAVAILABLE" ? "MODEL_UNAVAILABLE" : "EMBEDDING_FAILED";
      }
    }
    return await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '4s'`;
      // Re-read after inference. Persist the decision and its hits under the same snapshot.
      const current = await queryEvidence(tx, queryAnalysisId, clock());
      const query = digest(initial) === digest(current) ? current : { reason: "EVIDENCE_CHANGED" };
      const queryHash = digest({ queryAnalysisId, query, text, profile, topK, retrieverVersion });
      return publish(tx, queryHash, vectorStatus, await decide(tx, scope, query, text, vector, topK));
    }, transaction);
  } catch (error) {
    if (handoff) {
      if (publishing) throw error;
      return fallback("RETRIEVAL_FAILED");
    }
    return noMatch(error?.code === "P2025" ? "ANALYSIS_UNAVAILABLE" : "DATABASE_UNAVAILABLE");
  }
}
