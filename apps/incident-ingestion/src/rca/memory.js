import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { digest } from "../analysis/identity.js";
import { queryEvidence } from "../memory/evidence.js";
import { retrieverVersion } from "../memory/retrieval.js";
import { dimensions, model, origin, provider, trustedKind } from "../memory/space.js";
import { compatibleMemory, embeddingVersion } from "../memory/verified.js";
import { CATALOG_VERSION, ENGINE_VERSION, POLICY_VERSION } from "../remediation/catalog.js";
import { configuration } from "./config.js";
import { INPUT_VERSION, RAG_PROMPT_VERSION, REUSE_PROMPT_VERSION, SCHEMA_VERSION } from "./contracts.js";
import { buildPrompt, buildReuseResult } from "./prompt.js";

// Historical identifiers are for the database only. Bind both halves of the
// search audit and serialize reuse with the FK check on a new invalidation.
async function source(tx, analysisId, searchId, profile, now) {
  const search = await tx.incidentMemorySearch.findUnique({ where: { requestId: searchId } });
  if (!search || search.queryAnalysisId !== analysisId || (profile && search.profile !== profile) ||
      search.retrieverVersion !== retrieverVersion || search.embeddingVersion !== embeddingVersion ||
      search.provider !== provider || search.model !== model ||
      !["EXACT_MATCH", "SIMILAR_MATCH"].includes(search.classification)) return null;
  const hit = await tx.incidentMemoryRetrieval.findUnique({
    where: { requestId_rank: { requestId: searchId, rank: 1 } },
  });
  if (!hit || hit.queryAnalysisId !== analysisId || hit.queryHash !== search.queryHash ||
      hit.retrieverVersion !== retrieverVersion ||
      !Array.isArray(search.candidates) || !search.candidates.some(c => c?.id === hit.memoryId && c.rank === 1 && !c.rejection &&
        c.classification === search.classification)) return null;

  await tx.$queryRaw`SELECT id FROM "IncidentMemory" WHERE id = ${hit.memoryId}::uuid FOR UPDATE`;
  const memory = await tx.incidentMemory.findFirst({
    where: { id: hit.memoryId, ...compatibleMemory(search.profile),
      plan: { engineVersion: ENGINE_VERSION, policyVersion: POLICY_VERSION,
        catalogVersion: CATALOG_VERSION, executionAllowed: false },
      rootCauseAnalysis: { state: "COMPLETED", inputVersion: INPUT_VERSION, schemaVersion: SCHEMA_VERSION },
    },
    include: origin,
  });
  if (!memory || memory.verifiedAt.getTime() > now) return null;
  const job = await tx.incidentMemoryEmbedding.findUnique({
    where: { memoryId_version: { memoryId: memory.id, version: embeddingVersion } },
  });
  if (!job || job.inputHash !== memory.contentHash ||
      (hit.embeddingVersion !== null && (hit.embeddingVersion !== embeddingVersion || job.state !== "READY")) ||
      (job.state === "READY" && (job.provider !== provider || job.model !== model || job.dimensions !== dimensions))) return null;
  const kind = trustedKind(memory);
  if (!kind) return null;
  return { memory, kind, classification: search.classification };
}

export async function selectAssessment(tx, stage, now) {
  const { inputId: analysisId, configuration: { searchId, profile } } = stage;
  const selected = await source(tx, analysisId, searchId, profile, now);
  if (!selected) return null;
  const { memory, kind, classification } = selected;
  const current = await queryEvidence(tx, analysisId, now, true);
  if (current.kind !== kind || current.incidentId === memory.incidentId ||
      current.incidentId !== stage.incidentId || current.aiContext.collection.collectionId !== stage.collectionId) return null;
  const exact = classification === "EXACT_MATCH";
  if (exact && (!current.corroborated || current.fingerprint !== memory.fingerprint)) return null;
  return {
    provenance: { assessmentMode: exact ? "REUSED" : "ASSISTED", memorySearchId: searchId,
      memoryId: memory.id, memoryHash: memory.contentHash },
    history: { kind, before: memory.findings.before.value, after: memory.recovery.after.value,
      requests: memory.recovery.after.requests },
    current,
  };
}

// Only called while owning the RCA stage. No provider reservation or quota is
// involved. A failed citation or budget check falls back to the standard RCA.
export async function reuseAssessment(tx, stage, selection) {
  const { current, provenance } = selection;
  const settings = configuration(stage.configuration.provider, stage.configuration.settings);
  let prompt;
  try {
    prompt = buildPrompt(current.aiContext, { maxInputTokens: settings.maxInputTokens,
      countTokens: settings.tokenizer === "o200k_base" ? countTokens : undefined });
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) return null;
    throw error;
  }
  const result = buildReuseResult(prompt, current.kind, current.pair);
  if (!result) return null;
  const request = {
    evidenceAnalysisId: stage.inputId, ...provenance, provider: "memory", model: "deterministic-v1",
    inputVersion: INPUT_VERSION, schemaVersion: SCHEMA_VERSION, promptVersion: REUSE_PROMPT_VERSION,
    configuration: settings, evidenceMap: prompt.evidenceMap, budget: prompt.budget,
  };
  const requestHash = digest({ request, inputHash: current.inputHash, input: prompt.input, result });
  await tx.incidentRootCauseAnalysis.createMany({
    data: [{ ...request, requestHash, automatic: true, reservations: 0, state: "COMPLETED", result }],
    skipDuplicates: true,
  });
  return tx.incidentRootCauseAnalysis.findUniqueOrThrow({ where: { requestHash } });
}

// A stored report never grants lasting permission to use a revoked source.
export async function validAssessmentSource(tx, rca, now, profile) {
  const mode = rca.assessmentMode ?? "FRESH";
  if (mode === "FRESH") return !rca.memoryId && !rca.memorySearchId && !rca.memoryHash &&
    ![RAG_PROMPT_VERSION, REUSE_PROMPT_VERSION].includes(rca.promptVersion);
  if (!rca.memorySearchId || !rca.memoryId || !rca.memoryHash) return false;
  const selected = await source(tx, rca.evidenceAnalysisId, rca.memorySearchId, profile, now);
  if (!selected || selected.memory.id !== rca.memoryId || selected.memory.contentHash !== rca.memoryHash ||
      selected.memory.incidentId === rca.evidenceAnalysis.context.incidentId) return false;
  return mode === "REUSED"
    ? rca.promptVersion === REUSE_PROMPT_VERSION && selected.classification === "EXACT_MATCH" &&
      rca.provider === "memory" && rca.attempts === 0
    : mode === "ASSISTED" && rca.promptVersion === RAG_PROMPT_VERSION && selected.classification === "SIMILAR_MATCH";
}
