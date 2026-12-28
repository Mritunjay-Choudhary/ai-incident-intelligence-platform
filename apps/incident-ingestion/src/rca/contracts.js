export const INPUT_VERSION = 1;
export const PROMPT_VERSION = "1.2.0";
export const RAG_PROMPT_VERSION = "rag-1.0.0";
export const REUSE_PROMPT_VERSION = "reuse-1.0.0";
export const SCHEMA_VERSION = "1.0.0";
export const ASSESSMENTS = ["INSUFFICIENT", "OBSERVATIONS", "HYPOTHESES", "SUPPORTED"];
export const STATES = ["RESERVED", "IN_FLIGHT", "COMPLETED", "FAILED", "UNCERTAIN"];

const object = (properties) => ({
  type: "object", additionalProperties: false, properties, required: Object.keys(properties),
});
const list = (items, maxItems, minItems = 0) => ({ type: "array", items, minItems, maxItems });
const string = { type: "string" };
const claim = { statement: string, evidenceIds: list(string, 6, 1) };

// SUPPORTED applies only to corroborated observations. Causes remain hypotheses.
export const RCA_SCHEMA = object({
  assessment: { type: "string", enum: ASSESSMENTS },
  summary: string,
  symptoms: list(object(claim), 6),
  hypotheses: list(object({ ...claim, confidence: { type: "string", enum: ["LOW", "MEDIUM"] } }), 4),
  supportedConclusions: list(object(claim), 3),
  affectedServices: list(string, 4),
  missingEvidence: list(string, 6),
  recommendedInvestigations: list(string, 6, 1),
});

// buildPrompt(aiContext, { maxInputTokens, countTokens?, history? }) returns
// { instructions, input (JSON string), evidenceMap, budget }.
// history is a single historical comparison { kind, before, after, requests }.
// It is projected separately and never receives an evidence ID.
// evidenceMap[E1..En] = { path (aiContext pointer), refs (snapshot pointers), source }
// source is metrics, logs, traces or correlation. Only sent observations get IDs.
// validateResult(value, prompt) throws on failure and returns the validated object.
// Providers implement generate({ model, instructions, input, schema, maxOutputTokens,
// timeoutMs, maxAttempts }) -> { value, usage, attempts }. Each request is bounded.
// usage is null or { inputTokens, outputTokens, totalTokens, thinkingTokens? }.
// outputTokens includes thinking when reported separately by the provider.
export class ProviderError extends Error {
  constructor(code, { uncertain = false, attempts = 1, usage = null } = {}) {
    super(code);
    this.code = code;
    this.uncertain = uncertain;
    this.attempts = attempts;
    this.usage = usage;
  }
}

export function mockProvider(generate) {
  return { name: "mock", generate };
}

export function tokenUsage(inputTokens, outputTokens, totalTokens, thinkingTokens) {
  if (![inputTokens, outputTokens, totalTokens].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      inputTokens + outputTokens !== totalTokens) return null;
  if (thinkingTokens !== undefined &&
      (!Number.isSafeInteger(thinkingTokens) || thinkingTokens < 0 || thinkingTokens > outputTokens)) return null;
  return { inputTokens, outputTokens, totalTokens, ...(thinkingTokens !== undefined && { thinkingTokens }) };
}
