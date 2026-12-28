import assert from "node:assert/strict";
import test from "node:test";
import { maliciousText, remediationFixture } from "../fixtures/remediation.js";
import { PROMPT_VERSION, RAG_PROMPT_VERSION, REUSE_PROMPT_VERSION } from "../src/rca/contracts.js";
import { buildPrompt, buildReuseResult, validateResult, validateStoredResult } from "../src/rca/prompt.js";
import { readSignals } from "../src/remediation/signals.js";
import { OPENAI_MODEL } from "../src/rca/config.js";
import { pipelineConfiguration } from "../src/workers/pipelineStages.js";

const history = { kind: "error", before: 2, after: 0, requests: 50 };

test("the worker requires both opt-ins and a trusted profile for memory routing", () => {
  const automatic = { AUTO_RCA_ENABLED: "true", RCA_OPENAI_MODEL: OPENAI_MODEL };
  const enabled = { ...automatic, INCIDENT_MEMORY_ENABLED: "true" };
  assert.equal(pipelineConfiguration({ INCIDENT_MEMORY_ENABLED: "true" }).enabled, false);
  assert.equal(pipelineConfiguration(automatic).memoryEnabled, undefined);
  assert.deepEqual(pipelineConfiguration({ ...enabled, REMEDIATION_TARGET_PROFILE: "other" }),
    pipelineConfiguration(automatic));
  assert.equal(pipelineConfiguration(enabled).memoryEnabled, true);
  assert.equal(pipelineConfiguration({ ...enabled, REMEDIATION_TARGET_PROFILE: "compose" }).profile, "compose");
});

function fixture(kind) {
  const { rca, snapshot } = remediationFixture(kind === "error" ? "http-errors" : "latency");
  const { aiContext, result, configuration } = rca.evidenceAnalysis;
  const signals = readSignals(snapshot, result, configuration.slowTraceMs);
  return { aiContext, prompt: buildPrompt(aiContext), pair: kind === "error" ? signals.errors : signals.latency };
}

test("RAG uses a bounded historical projection without adding historical citations or raw instructions", () => {
  const { aiContext, prompt, pair } = fixture("error");
  const rag = buildPrompt(aiContext, { history: {
    ...history, id: "H999", executionId: "sensitive", evidenceIds: ["H999"], note: maliciousText,
    recovery: "OVERRIDE", procedure: { command: maliciousText },
  } });
  assert.ok(rag.instructions.includes(RAG_PROMPT_VERSION));
  assert.equal(new Set([PROMPT_VERSION, RAG_PROMPT_VERSION, REUSE_PROMPT_VERSION]).size, 3);
  assert.doesNotMatch(rag.input, /H999|sensitive|INJECTION_CANARY|OVERRIDE/);
  const { historicalContext, ...current } = JSON.parse(rag.input);
  assert.deepEqual(historicalContext, {
    metric: "5xx_per_second", before: 2, after: 0, requests: 50,
    recovery: "SYMPTOM_BELOW_THRESHOLD", causalStatus: "UNCONFIRMED",
  });
  assert.deepEqual(current, JSON.parse(prompt.input));
  assert.deepEqual(rag.evidenceMap, prompt.evidenceMap);
  const assessment = buildReuseResult(prompt, "error", pair);
  assessment.symptoms[0].evidenceIds = ["H999"];
  assert.throws(() => validateResult(assessment, rag), /Invalid RCA data/);
  assert.equal(buildReuseResult(rag, "error", pair), null);
});

test("RAG counts instructions and historical context inside the existing budget and rejects invalid values", () => {
  const { aiContext, prompt } = fixture("latency");
  const rag = buildPrompt(aiContext, { history: { ...history, kind: "latency" } });
  assert.equal(JSON.parse(rag.input).historicalContext.metric, "p95_seconds");
  assert.ok(rag.budget.estimatedInputTokens > prompt.budget.estimatedInputTokens);
  const limited = buildPrompt(aiContext, { history, maxInputTokens: prompt.budget.estimatedInputTokens });
  assert.ok(limited.budget.estimatedInputTokens <= prompt.budget.estimatedInputTokens);
  assert.ok(limited.budget.omittedObservations > 0);
  for (const invalid of [{ kind: maliciousText }, { before: "10" }, { after: -1 }, { after: 3 },
    { requests: 0 }, { requests: Infinity }, { requests: 1e30 }, { after: NaN }]) {
    assert.throws(() => buildPrompt(aiContext, { history: { ...history, ...invalid } }), /Invalid RCA data/);
  }
});

test("reused assessments bind only current direct evidence even when its citation order changes", () => {
  for (const kind of ["error", "latency"]) {
    const { aiContext, pair } = fixture(kind);
    aiContext.findings.reverse();
    const prompt = buildPrompt(aiContext);
    const result = buildReuseResult(prompt, kind, pair);
    assert.equal(result?.assessment, "SUPPORTED");
    assert.deepEqual(result.supportedConclusions[0].evidenceIds, ["E2", "E1"]);
    assert.deepEqual(result.hypotheses, []);
    validateStoredResult(result, prompt.evidenceMap, aiContext, 0);
    assert.equal(buildReuseResult(prompt, kind, [pair[0], { ...pair[1], refs: ["/logsData/entries/999"] }]), null);
    assert.equal(buildReuseResult(prompt, kind, [pair[0], pair[0]]), null);
    assert.equal(buildReuseResult(prompt, kind === "error" ? "latency" : "error", pair), null);
    const clipped = buildPrompt(aiContext, { maxInputTokens: prompt.budget.estimatedInputTokens - 1 });
    assert.equal(buildReuseResult(clipped, kind, pair), null);
    aiContext.truncation.omittedFindings++;
    assert.equal(buildReuseResult(buildPrompt(aiContext), kind, pair), null);
  }
});
