import { randomUUID } from "node:crypto";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { digest } from "../analysis/identity.js";
import { isUuid } from "../analysis/process.js";
import { databaseNow, lockRcaRequest, startAutomaticRca } from "./automaticBudget.js";
import { configuration } from "./config.js";
import { INPUT_VERSION, PROMPT_VERSION, RAG_PROMPT_VERSION, SCHEMA_VERSION, RCA_SCHEMA, ProviderError, tokenUsage } from "./contracts.js";
import { buildPrompt, validateResult } from "./prompt.js";

const reservationMs = 30000;
const maxReservations = 3;
const released = { claimToken: null, leaseExpiresAt: null };
const terminalStates = new Set(["COMPLETED", "FAILED", "UNCERTAIN"]);
const failureCodes = new Set([
  "authentication", "rate_limit", "quota", "rejected", "server", "timeout", "network",
  "refusal", "incomplete", "malformed_response", "provider_failed",
]);

async function reserve(table, request, clock, allowDispatch) {
  const claimToken = randomUUID();
  const leaseExpiresAt = new Date(clock() + reservationMs);
  const where = { requestHash: request.requestHash };
  if (allowDispatch) {
    const { count } = await table.createMany({
      data: [{ ...request, claimToken, leaseExpiresAt }], skipDuplicates: true,
    });
    if (count) return claimToken;
  }

  const row = allowDispatch ? await table.findUniqueOrThrow({ where }) : await table.findUnique({ where });
  if (!row || (row.state === "RESERVED" && !allowDispatch)) return null;
  const now = new Date(clock());
  // Capacity denial leaves a reclaimable reservation and does not consume
  // the retry allowance for abandoned pre-dispatch claims.
  if (row.state === "RESERVED" && !row.claimToken && !row.leaseExpiresAt) {
    const claimed = await table.updateMany({
      where: { ...where, state: "RESERVED", ...released },
      data: { claimToken, leaseExpiresAt },
    });
    return claimed.count ? claimToken : null;
  }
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
async function finish(prisma, owner, outcome, clock, automation) {
  const write = async (client, data) => {
    // Admission and result publication lock the stage before the RCA row.
    // The RCA reservation can still publish its own result after losing the
    // separate stage claim. The new stage owner will reconcile that result.
    const publishStage = !automation?.ownsStage || await automation.ownsStage(client);
    await lockRcaRequest(client, owner.requestHash);
    const now = automation ? await databaseNow(client) : new Date(clock());
    const table = client.incidentRootCauseAnalysis;
    const inFlight = { ...owner, state: "IN_FLIGHT" };
    const saved = await table.updateMany({
      where: { ...inFlight, leaseExpiresAt: { gt: now } }, data: { ...released, ...data },
    });
    if (!saved.count) {
      await table.updateMany({ where: { ...inFlight, leaseExpiresAt: { lte: now } },
        data: { ...released, state: "UNCERTAIN", failureCode: "dispatch_expired" } });
    }
    const row = await table.findUniqueOrThrow({ where: { requestHash: owner.requestHash } });
    if (automation && publishStage && terminalStates.has(row.state) &&
        (!automation.ownsStage || await automation.ownsStage(client))) await automation.onTerminal(client, row);
    return row;
  };
  const persist = (data) => prisma.$transaction((tx) => write(tx, data));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await persist(outcome);
    } catch {
      // If the database remains unavailable, the in-flight lease fences replay.
    }
  }
  const { attempts, usage } = outcome;
  return persist({ state: "UNCERTAIN", failureCode: "persistence_unknown", attempts, usage });
}

// The stage records the admitted identity in the quota transaction. A replacement
// must observe that identity even if evidence, memory or worker settings changed.
export async function reconcileDispatch(prisma, stage, automation) {
  const requestHash = stage.rcaRequestHash;
  const now = await databaseNow(prisma);
  await reserve(prisma.incidentRootCauseAnalysis, { requestHash }, () => now.getTime(), false);
  return prisma.$transaction(async tx => {
    const publish = await automation.ownsStage(tx);
    const row = await tx.incidentRootCauseAnalysis.findUniqueOrThrow({ where: { requestHash } });
    if (row.evidenceAnalysisId !== stage.inputId || row.state === "RESERVED") {
      throw new Error("Invalid dispatched RCA identity");
    }
    if (publish && terminalStates.has(row.state)) await automation.onTerminal(tx, row);
    return row;
  });
}

export async function runRca(prisma, evidenceAnalysisId, provider, options, clock = Date.now, automation) {
  if (!isUuid(evidenceAnalysisId)) throw new TypeError("Expected an evidence analysis UUID");
  const allowDispatch = automation?.allowDispatch !== false;
  if (automation && (typeof automation.onTerminal !== "function" || (allowDispatch &&
      [automation.dailyRequestLimit, automation.concurrency].some((value) => !Number.isSafeInteger(value) || value < 1)))) {
    throw new TypeError("Invalid automatic RCA admission limits or terminal callback");
  }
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

  const limits = {
    maxInputTokens: settings.maxInputTokens,
    countTokens: settings.tokenizer === "o200k_base" ? countTokens : undefined,
  };
  let prompt = buildPrompt(aiContext, limits);
  const selection = automation?.selection;
  if (selection) {
    if (selection.provenance.assessmentMode !== "ASSISTED" || !automation.validateAdmission ||
        digest(selection.current.aiContext) !== digest(aiContext)) return { state: "RETRY_FRESH" };
    try {
      const assisted = buildPrompt(aiContext, { ...limits, history: selection.history });
      if (assisted.budget.omittedObservations > prompt.budget.omittedObservations) return { state: "RETRY_FRESH" };
      prompt = assisted;
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) return { state: "RETRY_FRESH" };
      throw error;
    }
  }
  const request = {
    evidenceAnalysisId: row.id, provider: provider.name, model: settings.model,
    inputVersion: INPUT_VERSION, promptVersion: selection ? RAG_PROMPT_VERSION : PROMPT_VERSION,
    schemaVersion: SCHEMA_VERSION, ...selection?.provenance,
    configuration: settings, evidenceMap: prompt.evidenceMap, budget: prompt.budget,
  };
  const requestHash = digest({
    request, aiContext, instructions: prompt.instructions, input: prompt.input, schema: RCA_SCHEMA,
  });
  const table = prisma.incidentRootCauseAnalysis;
  const databaseTime = automation && (await databaseNow(prisma)).getTime();
  const claimToken = await reserve(table, { ...request, requestHash }, automation ? () => databaseTime : clock, allowDispatch);
  if (claimToken) {
    const owner = { requestHash, claimToken };
    const dispatchMs = settings.maxAttempts * (settings.timeoutMs + 2000) + reservationMs;
    const where = { ...owner, state: "RESERVED" };
    const admissionStartedAt = performance.now();
    const admission = automation
      ? await startAutomaticRca(prisma, where, dispatchMs, settings.maxAttempts, automation)
      : await prisma.$transaction(async (tx) => {
        await lockRcaRequest(tx, requestHash);
        const now = clock();
        const { count } = await tx.incidentRootCauseAnalysis.updateMany({
          where: { ...where, leaseExpiresAt: { gt: new Date(now) } },
          data: { state: "IN_FLIGHT", leaseExpiresAt: new Date(now + dispatchMs) },
        });
        return { started: count > 0 };
      });
    if (admission.deferred) return admission.deferred;
    if (admission.started) {
      // A suspended process must still have the full request window in its
      // concurrency lease before it begins a provider call.
      if (performance.now() - admissionStartedAt >= reservationMs) {
        return finish(prisma, owner, { state: "UNCERTAIN", failureCode: "dispatch_expired" }, clock, automation);
      }
      const outcome = await generate(provider, settings, prompt);
      return finish(prisma, owner, outcome, clock, automation);
    }
  }
  const where = { requestHash };
  if (!automation) return table.findUniqueOrThrow({ where });
  return prisma.$transaction(async (tx) => {
    const publishStage = !automation.ownsStage || await automation.ownsStage(tx);
    const row = await tx.incidentRootCauseAnalysis.findUnique({ where });
    if (!allowDispatch && (!row || row.state === "RESERVED")) return { state: "SKIPPED" };
    if (publishStage && row && terminalStates.has(row.state)) await automation.onTerminal(tx, row);
    return row;
  });
}
