import { randomUUID } from "node:crypto";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { digest } from "../analysis/identity.js";
import { isUuid } from "../analysis/process.js";
import { configuration } from "./config.js";
import { INPUT_VERSION, PROMPT_VERSION, SCHEMA_VERSION, RCA_SCHEMA, ProviderError, tokenUsage } from "./contracts.js";
import { buildPrompt, validateResult } from "./prompt.js";

const reservationMs = 30000;
const maxReservations = 3;
const released = { claimToken: null, leaseExpiresAt: null };
const failureCodes = new Set([
  "authentication", "rate_limit", "quota", "rejected", "server", "timeout", "network",
  "refusal", "incomplete", "malformed_response", "provider_failed",
]);

async function reserve(table, request, clock) {
  const claimToken = randomUUID();
  const leaseExpiresAt = new Date(clock() + reservationMs);
  const where = { requestHash: request.requestHash };
  const { count } = await table.createMany({
    data: [{ ...request, claimToken, leaseExpiresAt }], skipDuplicates: true,
  });
  if (count) return claimToken;

  const row = await table.findUniqueOrThrow({ where });
  const now = new Date(clock());
  if (!row.leaseExpiresAt || row.leaseExpiresAt > now) return null;
  const expired = {
    ...where, state: row.state, claimToken: row.claimToken, leaseExpiresAt: { lte: now },
  };
  // Only a pre-dispatch reservation can safely change hands.
  if (row.state === "RESERVED" && row.reservations < maxReservations) {
    const claimed = await table.updateMany({
      where: expired, data: { claimToken, leaseExpiresAt, reservations: { increment: 1 } },
    });
    return claimed.count ? claimToken : null;
  }
  if (row.state === "RESERVED" || row.state === "IN_FLIGHT") {
    const failure = row.state === "RESERVED"
      ? { state: "FAILED", failureCode: "reservation_exhausted" }
      : { state: "UNCERTAIN", failureCode: "dispatch_expired" };
    await table.updateMany({ where: expired, data: { ...released, ...failure } });
  }
  return null;
}

function providerMetadata(response, maxAttempts) {
  const { attempts, usage } = response ?? {};
  const metadata = {};
  if (Number.isInteger(attempts) && attempts >= 1 && attempts <= maxAttempts) metadata.attempts = attempts;
  if (usage) {
    const counts = tokenUsage(usage.inputTokens, usage.outputTokens, usage.totalTokens, usage.thinkingTokens);
    if (counts) metadata.usage = counts;
  }
  return metadata;
}

async function generate(provider, settings, prompt) {
  const { model, timeoutMs, maxAttempts, maxOutputTokens } = settings;
  const { input, instructions } = prompt;
  let response;
  try {
    response = await provider.generate({ model, timeoutMs, maxAttempts, maxOutputTokens,
      instructions, input, schema: RCA_SCHEMA });
  } catch (error) {
    if (!(error instanceof ProviderError) || !failureCodes.has(error.code)) {
      return { state: "UNCERTAIN", failureCode: "unknown_provider_error" };
    }
    return {
      state: error.uncertain ? "UNCERTAIN" : "FAILED",
      failureCode: error.code, ...providerMetadata(error, maxAttempts),
    };
  }
  const metadata = providerMetadata(response, maxAttempts);
  try {
    if (!metadata.attempts || (response.usage != null && !metadata.usage) ||
        metadata.usage?.outputTokens > maxOutputTokens) throw new RangeError();
    const result = validateResult(response.value, prompt);
    return { ...metadata, state: "COMPLETED", result };
  } catch {
    return { ...metadata, state: "FAILED", failureCode: "invalid_output" };
  }
}

// Replay only the identical guarded database write. An acknowledgement may
// have been lost after commit. The stored state wins in every race.
async function finish(table, owner, outcome) {
  const write = (data) => table.updateMany({
    where: { ...owner, state: "IN_FLIGHT" }, data: { ...released, ...data },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await write(outcome);
      return;
    } catch {
      // If the database remains unavailable, the in-flight lease fences replay.
    }
  }
  const { attempts, usage } = outcome;
  await write({ state: "UNCERTAIN", failureCode: "persistence_unknown", attempts, usage });
}

export async function runRca(prisma, evidenceAnalysisId, provider, options, clock = Date.now) {
  if (!isUuid(evidenceAnalysisId)) throw new TypeError("Expected an evidence analysis UUID");
  const settings = configuration(provider.name, options);
  const row = await prisma.incidentEvidenceAnalysis.findUniqueOrThrow({
    where: { id: evidenceAnalysisId },
    select: { id: true, processorVersion: true, collectionId: true, inputHash: true, aiContext: true },
  });
  const { aiContext } = row;
  if (row.processorVersion !== "1.1.0" || aiContext?.processorVersion !== row.processorVersion ||
      row.inputHash !== aiContext.inputHash || row.collectionId !== aiContext.collection?.collectionId) {
    throw new TypeError("Incompatible evidence analysis");
  }

  const prompt = buildPrompt(aiContext, {
    maxInputTokens: settings.maxInputTokens,
    countTokens: settings.tokenizer === "o200k_base" ? countTokens : undefined,
  });
  const request = {
    evidenceAnalysisId: row.id, provider: provider.name, model: settings.model,
    inputVersion: INPUT_VERSION, promptVersion: PROMPT_VERSION, schemaVersion: SCHEMA_VERSION,
    configuration: settings, evidenceMap: prompt.evidenceMap, budget: prompt.budget,
  };
  const requestHash = digest({
    request, aiContext, instructions: prompt.instructions, input: prompt.input, schema: RCA_SCHEMA,
  });
  const table = prisma.incidentRootCauseAnalysis;
  const claimToken = await reserve(table, { ...request, requestHash }, clock);
  if (claimToken) {
    const owner = { requestHash, claimToken };
    const now = clock();
    const dispatchMs = settings.maxAttempts * (settings.timeoutMs + 2000) + reservationMs;
    const started = await table.updateMany({
      where: { ...owner, state: "RESERVED", leaseExpiresAt: { gt: new Date(now) } },
      data: { state: "IN_FLIGHT", leaseExpiresAt: new Date(now + dispatchMs) },
    });
    if (started.count) {
      const outcome = await generate(provider, settings, prompt);
      await finish(table, owner, outcome);
    }
  }
  return table.findUniqueOrThrow({ where: { requestHash } });
}
