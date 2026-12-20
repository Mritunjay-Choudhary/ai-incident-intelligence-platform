import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { PROCESSOR_VERSION } from "../analysis/contracts.js";
import { digest } from "../analysis/identity.js";
import { processCollection } from "../analysis/persistence.js";
import { fromEnvironment } from "../rca/config.js";
import { INPUT_VERSION, PROMPT_VERSION, SCHEMA_VERSION } from "../rca/contracts.js";
import { runRca } from "../rca/execute.js";
import { createGeminiProvider } from "../rca/gemini.js";
import { createOpenAIProvider } from "../rca/openai.js";
import { CATALOG_VERSION, ENGINE_VERSION, POLICY_VERSION } from "../remediation/catalog.js";
import { recommendRemediation } from "../remediation/persistence.js";

const versions = {
  ANALYSIS: digest({ processor: PROCESSOR_VERSION }),
  RCA: digest({ input: INPUT_VERSION, prompt: PROMPT_VERSION, schema: SCHEMA_VERSION }),
  RECOMMENDATION: digest({ engine: ENGINE_VERSION, policy: POLICY_VERSION, catalog: CATALOG_VERSION }),
};
export const pipelinePollMs = 2_000;

function integer(raw, fallback, max) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RangeError("Invalid automatic RCA limit");
  return value;
}

export function pipelineConfiguration(env) {
  if (env.AUTO_RCA_ENABLED !== "true") return { enabled: false, concurrency: 1 };
  const settings = fromEnvironment(env);
  const dailyRequestLimit = integer(env.AUTO_RCA_DAILY_REQUEST_LIMIT, 12, 10_000);
  if (dailyRequestLimit < settings.maxAttempts) throw new RangeError("Automatic RCA budget is below the attempt limit");
  return {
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

export async function claimPipelineStage(prisma) {
  return prisma.$transaction(async (tx) => {
    const [candidate] = await tx.$queryRaw`
      SELECT "id", "kind" FROM "IncidentPipelineStage"
      WHERE "state" IN ('PENDING', 'PROCESSING', 'QUOTA_DEFERRED')
        AND "availableAt" <= CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
      ORDER BY "availableAt", "id" LIMIT 1
      FOR UPDATE SKIP LOCKED
    `;
    if (!candidate) return null;
    // A recovered RCA claim can outlive the provider's bounded dispatch lease.
    const leaseSeconds = candidate.kind === "RCA" ? 450 : 30;
    const claimToken = randomUUID();
    await tx.$executeRaw`
      UPDATE "IncidentPipelineStage"
      SET "state" = 'PROCESSING', "claimToken" = ${claimToken}::uuid,
        "availableAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + ${leaseSeconds} * INTERVAL '1 second',
        "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC', "attempts" = "attempts" + 1,
        "failureCode" = NULL
      WHERE "id" = ${candidate.id}
    `;
    return tx.incidentPipelineStage.findUniqueOrThrow({ where: { id: candidate.id } });
  }, { isolationLevel: "ReadCommitted" });
}

function finishStage(tx, stage, state, { resultId, failureCode, availableAt = null } = {}) {
  return tx.incidentPipelineStage.updateMany({
    where: { id: stage.id, state: "PROCESSING", ...(stage.claimToken && { claimToken: stage.claimToken }) },
    data: { state, claimToken: null, availableAt, resultId, failureCode },
  });
}

function configuredProvider(name, env) {
  return name === "gemini"
    ? createGeminiProvider({ apiKey: env.GEMINI_API_KEY })
    : createOpenAIProvider({ apiKey: env.OPENAI_API_KEY });
}

async function processRcaStage(prisma, stage, policy, env, providerFactory) {
  const current = await prisma.incidentPipelineStage.findFirst({
    where: { id: stage.id, state: "PROCESSING", claimToken: stage.claimToken },
    select: { id: true },
  });
  if (!current) return;
  const { provider: name, settings } = stage.configuration;
  let provider;
  if (policy.enabled) {
    try {
      provider = providerFactory(name, env);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  const configured = provider?.name === name;
  const canDispatch = configured && settings.maxAttempts <= policy.dailyRequestLimit;
  const row = await runRca(prisma, stage.inputId, configured ? provider : { name }, settings, Date.now, {
    allowDispatch: canDispatch,
    dailyRequestLimit: policy.dailyRequestLimit,
    concurrency: policy.concurrency,
    ownsStage: async (tx) => {
      const [owned] = await tx.$queryRaw`
        SELECT "id" FROM "IncidentPipelineStage" WHERE "id" = ${stage.id}
          AND "state" = 'PROCESSING' AND "claimToken" = ${stage.claimToken}::uuid
          AND "availableAt" > clock_timestamp() AT TIME ZONE 'UTC'
        FOR UPDATE
      `;
      return Boolean(owned);
    },
    onTerminal: async (tx, result) => {
      const quota = result.state === "FAILED" && ["quota", "rate_limit"].includes(result.failureCode);
      // The RCA claim already fences dispatch. Any stage claimant may publish
      // the same terminal result if its own lease expired during recovery.
      const completed = await finishStage(tx, { id: stage.id }, quota ? "QUOTA_DEFERRED" : result.state, {
        resultId: result.id, failureCode: result.failureCode,
      });
      if (completed.count && result.state === "COMPLETED") {
        await enqueuePipelineStage(tx, stage, "RECOMMENDATION", result.id);
      }
    },
  });
  if (row.state === "QUOTA_DEFERRED" || row.state === "SKIPPED") {
    if (row.state === "SKIPPED" && policy.enabled) {
      await finishStage(prisma, stage, "FAILED", { failureCode: "invalid_automatic_rca_configuration" });
      return;
    }
    await finishStage(prisma, stage, row.state, {
      availableAt: row.retryAt, failureCode: row.failureCode ?? "automatic_rca_disabled",
    });
  }
  if (row.state === "IN_FLIGHT" || row.state === "RESERVED") {
    await finishStage(prisma, stage, row.state === "IN_FLIGHT" ? "PROCESSING" : "PENDING", {
      availableAt: row.leaseExpiresAt ?? new Date(),
    });
  }
}

export async function processPipelineStage(prisma, stage, {
  policy = pipelineConfiguration(process.env), env = process.env, providerFactory = configuredProvider,
} = {}) {
  try {
    if (stage.version !== versions[stage.kind]) {
      await finishStage(prisma, stage, "FAILED", { failureCode: "processing_version_changed" });
      return;
    }
    if (stage.kind === "RCA") {
      await processRcaStage(prisma, stage, policy, env, providerFactory);
      return;
    }
    await prisma.$transaction(async (tx) => {
      const [owned] = await tx.$queryRaw`
        SELECT "id" FROM "IncidentPipelineStage" WHERE "id" = ${stage.id}
          AND "state" = 'PROCESSING' AND "claimToken" = ${stage.claimToken}::uuid
        FOR UPDATE
      `;
      if (!owned) return;
      if (stage.kind === "RECOMMENDATION") {
        const result = await recommendRemediation(prisma, stage.inputId, undefined, Date.now, tx);
        await finishStage(tx, stage, "COMPLETED", { resultId: result.id });
        return;
      }
      const analysis = await processCollection(prisma, stage.collectionId, {}, tx);
      await finishStage(tx, stage, "COMPLETED", { resultId: analysis.id });
      const { provider, settings, enabled } = policy;
      const skipped = { state: "SKIPPED", availableAt: null, failureCode: "automatic_rca_disabled" };
      await enqueuePipelineStage(tx, stage, "RCA", analysis.id, enabled ? { provider, settings } : {},
        enabled ? {} : skipped);
    }, { isolationLevel: "RepeatableRead", timeout: 15_000 });
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof RangeError || error.code === "P2025")) throw error;
    await finishStage(prisma, stage, "FAILED", { failureCode: "invalid_stage_input" });
  }
}

export async function runPipelineWorker({ prisma, policy, signal, logger = console }) {
  while (!signal.aborted) {
    try {
      const stage = await claimPipelineStage(prisma);
      if (stage && !signal.aborted) {
        await processPipelineStage(prisma, stage, { policy });
        continue;
      }
    } catch (error) {
      logger.error("Incident pipeline iteration failed", {
        code: /^P\d{4}$/.test(error?.code) ? error.code : "pipeline_error",
      });
    }
    await wait(pipelinePollMs, undefined, { signal }).catch(() => {});
  }
}
