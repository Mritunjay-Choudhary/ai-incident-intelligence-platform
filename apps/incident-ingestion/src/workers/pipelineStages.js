import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { PROCESSOR_VERSION } from "../analysis/contracts.js";
import { digest } from "../analysis/identity.js";
import { processCollection } from "../analysis/persistence.js";
import { fromEnvironment } from "../rca/config.js";
import { INPUT_VERSION, PROMPT_VERSION, RAG_PROMPT_VERSION, REUSE_PROMPT_VERSION, SCHEMA_VERSION } from "../rca/contracts.js";
import { reconcileDispatch, runRca } from "../rca/execute.js";
import { reuseAssessment, selectAssessment } from "../rca/memory.js";
import { retrieveMemory, retrieverVersion } from "../memory/retrieval.js";
import { createGeminiProvider } from "../rca/gemini.js";
import { createOpenAIProvider } from "../rca/openai.js";
import { CATALOG_VERSION, ENGINE_VERSION, POLICY_VERSION } from "../remediation/catalog.js";
import { recommendRemediation } from "../remediation/persistence.js";

const versions = {
  ANALYSIS: digest({ processor: PROCESSOR_VERSION }),
  RETRIEVAL: digest({ retrieverVersion, RAG_PROMPT_VERSION, REUSE_PROMPT_VERSION }),
  RCA: digest({ input: INPUT_VERSION, prompt: PROMPT_VERSION, schema: SCHEMA_VERSION }),
  RECOMMENDATION: digest({ engine: ENGINE_VERSION, policy: POLICY_VERSION, catalog: CATALOG_VERSION }),
};
export const pipelinePollMs = 2_000;
const defaultIdleMaxMs = 10_000;
const defaultMaxFailures = 5;
const rcaReconciliationFailures = 2;
const retryablePrismaCodes = new Set(["P1001", "P1002", "P1008", "P1017", "P2024", "P2028", "P2034"]);
const retryableDatabaseCode = /^(08[A-Z0-9]{3}|40001|40P01|53300|55P03|57P0[123]|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE)$/;

function integer(raw, fallback, max, min = 1) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError("Invalid pipeline limit");
  return value;
}

export function pipelineConfiguration(env) {
  const processing = {
    idleMaxMs: integer(env.PIPELINE_IDLE_MAX_MS, defaultIdleMaxMs, 60_000, pipelinePollMs),
    maxFailures: integer(env.PIPELINE_MAX_FAILURES, defaultMaxFailures, 12),
  };
  if (env.AUTO_RCA_ENABLED !== "true") return { ...processing, enabled: false, concurrency: 1 };
  const settings = fromEnvironment(env);
  const profile = env.REMEDIATION_TARGET_PROFILE ?? "local";
  const memoryEnabled = env.INCIDENT_MEMORY_ENABLED === "true" && ["local", "compose"].includes(profile);
  const dailyRequestLimit = integer(env.AUTO_RCA_DAILY_REQUEST_LIMIT, 12, 10_000);
  if (dailyRequestLimit < settings.maxAttempts) throw new RangeError("Automatic RCA budget is below the attempt limit");
  return {
    ...processing,
    ...(memoryEnabled && { memoryEnabled, profile }),
    enabled: true, dailyRequestLimit,
    concurrency: integer(env.AUTO_RCA_CONCURRENCY, 1, 8),
    provider: env.RCA_PROVIDER ?? "openai", settings,
  };
}

export async function enqueuePipelineStage(tx, collection, kind, inputId, configuration = {}, initial = {}) {
  const { incidentId, collectionId } = collection;
  const version = versions[kind];
  const id = digest({ kind, inputId, collectionId, version, configuration });
  await tx.incidentPipelineStage.createMany({
    data: [{ id, incidentId, collectionId, kind, inputId, version, configuration, ...initial }],
    skipDuplicates: true,
  });
}

export async function claimPipelineStage(prisma, signal) {
  return prisma.$transaction(async (tx) => {
    const [candidate] = await tx.$queryRaw`
      SELECT "id", "kind", ("state" = 'PROCESSING' AND "claimToken" IS NOT NULL) AS abandoned
      FROM "IncidentPipelineStage"
      WHERE "state" IN ('PENDING', 'PROCESSING', 'QUOTA_DEFERRED')
        AND "availableAt" <= CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
      ORDER BY "availableAt", "id" LIMIT 1
      FOR UPDATE SKIP LOCKED
    `;
    if (!candidate || signal?.aborted) return null;
    // A recovered RCA claim can outlive the provider's bounded dispatch lease.
    const leaseSeconds = candidate.kind === "RCA" ? 450 : candidate.kind === "RETRIEVAL" ? 60 : 30;
    const claimToken = randomUUID();
    await tx.$executeRaw`
      UPDATE "IncidentPipelineStage"
      SET "state" = 'PROCESSING', "claimToken" = ${claimToken}::uuid,
        "availableAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + ${leaseSeconds} * INTERVAL '1 second',
        "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC', "attempts" = "attempts" + 1,
        "failureCount" = "failureCount" + ${candidate.abandoned ? 1 : 0},
        "failureCode" = CASE WHEN ${candidate.abandoned} THEN 'stage_claim_abandoned' ELSE "failureCode" END
      WHERE "id" = ${candidate.id}
    `;
    return tx.incidentPipelineStage.findUniqueOrThrow({ where: { id: candidate.id } });
  }, { isolationLevel: "ReadCommitted" });
}

function finishStage(tx, stage, state, { resultId, failureCode = null, availableAt = null, failureCount } = {}) {
  return tx.incidentPipelineStage.updateMany({
    where: { id: stage.id, state: "PROCESSING", claimToken: stage.claimToken },
    data: { state, claimToken: null, availableAt, resultId, failureCode, failureCount },
  });
}

async function ownedStage(tx, stage) {
  if (!stage.claimToken) return undefined;
  const [owned] = await tx.$queryRaw`
    WITH locked AS MATERIALIZED (
      SELECT "availableAt", "rcaRequestHash" FROM "IncidentPipelineStage"
      WHERE "id" = ${stage.id} AND "state" = 'PROCESSING' AND "claimToken" = ${stage.claimToken}::uuid
      FOR UPDATE
    )
    SELECT clock_timestamp() AS now, "rcaRequestHash" FROM locked WHERE "availableAt" > clock_timestamp() AT TIME ZONE 'UTC'
  `;
  return owned;
}

function updateOwnedStage(prisma, stage, update) {
  return prisma.$transaction(async (tx) => {
    const owned = await ownedStage(tx, stage);
    if (owned) return update(tx, owned.now);
  });
}

export async function recoverPipelineStage(prisma, id, expectedAttempts) {
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) ||
      !Number.isSafeInteger(expectedAttempts) || expectedAttempts < 1 || expectedAttempts > 2_147_483_647) {
    throw new TypeError("Expected a pipeline stage ID and its recorded attempt count");
  }
  const now = new Date();
  const { count } = await prisma.incidentPipelineStage.updateMany({
    where: {
      id, attempts: expectedAttempts, kind: { in: ["ANALYSIS", "RETRIEVAL", "RECOMMENDATION"] },
      state: "FAILED", claimToken: null, resultId: null, failureCode: "stage_retries_exhausted", recoveredAt: null,
    },
    data: { state: "PENDING", availableAt: now, failureCode: null, failureCount: 0, recoveredAt: now },
  });
  return count === 1;
}

function configuredProvider(name, env) {
  return name === "gemini"
    ? createGeminiProvider({ apiKey: env.GEMINI_API_KEY })
    : createOpenAIProvider({ apiKey: env.OPENAI_API_KEY });
}

async function processRetrieval(prisma, stage, policy, clock, exhausted) {
  if (!await ownedStage(prisma, stage)) return;
  const { profile, provider, settings } = stage.configuration;
  const active = policy.enabled && policy.memoryEnabled && profile === policy.profile;
  const abstain = exhausted ? "RETRIES_EXHAUSTED" : !active ? "MEMORY_DISABLED" : undefined;
  await retrieveMemory(prisma, stage.inputId, { enabled: true, profile, clock, topK: 1 }, async (tx, decision) => {
    // Throw to roll back the search and hits if this owner lost its lease during inference.
    if (!await ownedStage(tx, stage)) throw new Error("Lost retrieval claim");
    await finishStage(tx, stage, "COMPLETED", { resultId: decision.requestId });
    await enqueuePipelineStage(tx, stage, "RCA", stage.inputId, {
      provider, settings, profile, searchId: decision.requestId, memoryVersion: stage.version,
    });
  }, abstain);
}

async function processRcaStage(prisma, stage, policy, env, providerFactory, exhausted, clock) {
  const { provider: name, settings, searchId, profile } = stage.configuration;
  const automation = {
    dailyRequestLimit: policy.dailyRequestLimit,
    concurrency: policy.concurrency,
    ownsStage: (tx) => ownedStage(tx, stage),
    onTerminal: async (tx, result) => {
      const quota = result.state === "FAILED" && ["quota", "rate_limit"].includes(result.failureCode);
      const completed = await finishStage(tx, stage, quota ? "QUOTA_DEFERRED" : result.state, {
        resultId: result.id, failureCode: result.failureCode,
      });
      if (completed.count && result.state === "COMPLETED") {
        await enqueuePipelineStage(tx, stage, "RECOMMENDATION", result.id);
      }
    },
  };
  let selection, bound;
  if (searchId) {
    const route = await prisma.$transaction(async tx => {
      const owned = await ownedStage(tx, stage);
      if (!owned) return null;
      if (owned.rcaRequestHash) return { bound: owned.rcaRequestHash };
      if (!policy.enabled || !policy.memoryEnabled || profile !== policy.profile ||
          stage.configuration.memoryVersion !== versions.RETRIEVAL || exhausted) return {};
      const selected = await selectAssessment(tx, stage, clock());
      if (!selected) return {};
      if (selected.provenance.assessmentMode === "ASSISTED") return { selection: selected };
      const reused = await reuseAssessment(tx, stage, selected);
      if (!reused) return {};
      if (!await ownedStage(tx, stage)) throw new Error("Lost reuse claim");
      await automation.onTerminal(tx, reused);
      return null;
    }, { isolationLevel: "ReadCommitted" });
    if (!route) return;
    ({ selection, bound } = route);
    automation.bindDispatch = async (tx, requestHash) => {
      const owned = await ownedStage(tx, stage);
      if (!owned || owned.rcaRequestHash) throw new Error("RCA dispatch already bound or expired");
      await tx.incidentPipelineStage.update({ where: { id: stage.id }, data: { rcaRequestHash: requestHash } });
    };
  } else if (!await ownedStage(prisma, stage)) return;

  let row;
  if (bound) {
    row = await reconcileDispatch(prisma, { ...stage, rcaRequestHash: bound }, automation);
  } else {
    let provider;
    if (policy.enabled && !exhausted) {
      try {
        provider = providerFactory(name, env);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
      }
    }
    const configured = provider?.name === name;
    automation.allowDispatch = configured && settings.maxAttempts <= policy.dailyRequestLimit;
    const run = options => runRca(prisma, stage.inputId, configured ? provider : { name }, settings, Date.now, options);
    if (selection) {
      row = await run({ ...automation, selection, validateAdmission: async tx => {
        const current = await selectAssessment(tx, stage, clock());
        return current && digest(current) === digest(selection);
      } });
    }
    if (!row || row.state === "RETRY_FRESH") row = await run(automation);
  }
  if (row.state === "SKIPPED" && (exhausted || policy.enabled)) {
    const failureCode = exhausted ? "stage_retries_exhausted" : "invalid_automatic_rca_configuration";
    await updateOwnedStage(prisma, stage, (tx) => finishStage(tx, stage, "FAILED", { failureCode }));
    return;
  }
  if (row.state === "QUOTA_DEFERRED" || row.state === "SKIPPED") {
    await updateOwnedStage(prisma, stage, (tx) => finishStage(tx, stage, row.state, {
      availableAt: row.retryAt, failureCode: row.failureCode ?? "automatic_rca_disabled",
    }));
  }
  if (row.state === "IN_FLIGHT" || row.state === "RESERVED") {
    await updateOwnedStage(prisma, stage, (tx, now) => {
      const nextCheck = row.state === "IN_FLIGHT" ? defaultIdleMaxMs : pipelinePollMs;
      const availableAt = new Date(Math.min(row.leaseExpiresAt?.getTime() ?? Infinity, now.getTime() + nextCheck));
      return finishStage(tx, stage, row.state === "IN_FLIGHT" ? "PROCESSING" : "PENDING", { availableAt });
    });
  }
}

function recordStageFailure(prisma, stage, error, maxFailures) {
  const invalid = error instanceof TypeError || error instanceof RangeError || error?.code === "P2025";
  const retryable = !invalid && (retryablePrismaCodes.has(error?.code) ||
    retryableDatabaseCode.test(error?.code) || retryableDatabaseCode.test(error?.meta?.code) || stage.kind === "RCA");
  return updateOwnedStage(prisma, stage, (tx, now) => {
    if (!retryable) {
      return finishStage(tx, stage, "FAILED", { failureCode: invalid ? "invalid_stage_input" : "stage_internal_error" });
    }
    const failureCount = stage.failureCount + 1;
    // RCA must inspect its durable reservation after hitting the dispatch
    // budget. Reconciliation uses the same identity with dispatch disabled.
    // After retrieval exhausts its attempts, allow one publication of a
    // no-match decision without rerunning search or inference.
    const publishingFallback = stage.kind === "RETRIEVAL" && failureCount === maxFailures;
    if (failureCount >= maxFailures && stage.kind !== "RCA" && !publishingFallback) {
      return finishStage(tx, stage, "FAILED", { failureCode: "stage_retries_exhausted", failureCount });
    }
    if (failureCount >= maxFailures + rcaReconciliationFailures && stage.kind === "RCA") {
      return finishStage(tx, stage, "UNCERTAIN", { failureCode: "persistence_unknown", failureCount });
    }
    const baseDelay = Math.min(60_000, pipelinePollMs * 2 ** (failureCount - 1));
    const availableAt = new Date(now.getTime() + Math.floor(baseDelay * (0.5 + Math.random() * 0.5)));
    return finishStage(tx, stage, "PENDING", { failureCode: "stage_retryable_failure", availableAt, failureCount });
  });
}

export async function processPipelineStage(prisma, stage, {
  policy = pipelineConfiguration(process.env), env = process.env, providerFactory = configuredProvider, clock = Date.now,
} = {}) {
  const maxFailures = policy.maxFailures ?? defaultMaxFailures;
  const exhausted = stage.failureCount >= maxFailures;
  try {
    if (stage.version !== versions[stage.kind]) {
      await updateOwnedStage(prisma, stage, (tx) => finishStage(tx, stage, "FAILED", { failureCode: "processing_version_changed" }));
      return;
    }
    if (stage.kind === "RETRIEVAL") {
      await processRetrieval(prisma, stage, policy, clock, exhausted);
      return;
    }
    if (stage.kind === "RCA") {
      await processRcaStage(prisma, stage, policy, env, providerFactory, exhausted, clock);
      return;
    }
    await prisma.$transaction(async (tx) => {
      if (!await ownedStage(tx, stage)) return;
      if (exhausted) {
        await finishStage(tx, stage, "FAILED", { failureCode: "stage_retries_exhausted" });
        return;
      }
      if (stage.kind === "RECOMMENDATION") {
        const result = await recommendRemediation(prisma, stage.inputId, undefined, clock, tx);
        await finishStage(tx, stage, "COMPLETED", { resultId: result.id });
        return;
      }
      const analysis = await processCollection(prisma, stage.collectionId, {}, tx);
      await finishStage(tx, stage, "COMPLETED", { resultId: analysis.id });
      const { provider, settings, enabled } = policy;
      if (enabled && policy.memoryEnabled && ["local", "compose"].includes(policy.profile)) {
        await enqueuePipelineStage(tx, stage, "RETRIEVAL", analysis.id, { provider, settings, profile: policy.profile });
        return;
      }
      const skipped = { state: "SKIPPED", availableAt: null, failureCode: "automatic_rca_disabled" };
      await enqueuePipelineStage(tx, stage, "RCA", analysis.id, enabled ? { provider, settings } : {},
        enabled ? {} : skipped);
    }, { isolationLevel: "RepeatableRead", timeout: 15_000 });
  } catch (error) {
    await recordStageFailure(prisma, stage, error, maxFailures);
  }
}

export async function runPipelineWorker({ prisma, policy, signal, logger = console, providerFactory }) {
  let idleMs = pipelinePollMs;
  while (!signal.aborted) {
    try {
      const stage = await claimPipelineStage(prisma, signal);
      if (stage) {
        if (signal.aborted) {
          await updateOwnedStage(prisma, stage, (tx, now) => finishStage(tx, stage, "PENDING", {
            availableAt: now, failureCode: stage.failureCode,
          }));
          return;
        }
        idleMs = pipelinePollMs;
        await processPipelineStage(prisma, stage, { policy, providerFactory });
        continue;
      }
    } catch (error) {
      logger.error("Incident pipeline iteration failed", {
        code: /^P\d{4}$/.test(error?.code) ? error.code : "pipeline_error",
      });
    }
    await wait(idleMs, undefined, { signal }).catch(() => {});
    idleMs = Math.min(idleMs * 2, policy.idleMaxMs ?? defaultIdleMaxMs);
  }
}
