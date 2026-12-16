import assert from "node:assert/strict";
import test from "node:test";
import { resolveEvidence } from "../src/analysis/identity.js";
import { processEvidence } from "../src/analysis/process.js";
import { mockProvider, RCA_SCHEMA } from "../src/rca/contracts.js";
import { GEMINI_MODEL } from "../src/rca/config.js";
import { createGeminiProvider } from "../src/rca/gemini.js";
import { buildPrompt, validateResult } from "../src/rca/prompt.js";
import { rcaCases, rcaSnapshot } from "../fixtures/rca.js";

// After explicit approval, evaluate three independent generations per synthetic case
// with the same model and settings. Review citations in context, uncertainty and the
// relevance of investigations. Count all failures. Never compare prose verbatim.
// These offline examples exercise the contract and cannot measure model accuracy.
const examples = {
  "http-errors": {
    findings: ["error_rate_increase", "log_error"],
    summary: "Payment 5xx rates increased and an HTTP 500 was logged.",
    investigation: "Compare error counts with request volume for the payment route.",
    conclusion: "Both metrics and logs show payment route errors.",
  },
  latency: {
    findings: ["latency_spike", "slow_observed_trace"],
    summary: "The rolling P95 peaked at 1.8 s and one trace lasted 1800 ms.",
    investigation: "Compare span durations across slow and typical requests.",
    hypothesis: "The payment handler may be spending longer waiting for a dependency.",
    missing: "Downstream span timings are unavailable.",
  },
  unavailability: {
    findings: ["target_down"],
    summary: "The target scrape failed at 2026-12-16T00:01:00.000Z. Application availability is uncertain.",
    investigation: "Check readiness and the scrape failure reason independently.",
    missing: "No independent availability probe was supplied.",
  },
  healthy: {
    findings: [],
    summary: "The scrape succeeded at 2026-12-16T00:01:00.000Z and sampled 5xx rates were zero.",
    investigation: "Check the alert window for symptoms outside these samples.",
  },
  missing: {
    findings: [],
    summary: "The failed collection leaves no data for assessment.",
    investigation: "Inspect collection errors for each source.",
    missing: "Metrics, logs and traces are unavailable.",
  },
  contradictory: {
    findings: ["log_error"],
    summary: "A 500 logged at 2026-12-16T00:00:00.000Z conflicts with zero sampled 5xx rates. The reason is uncertain.",
    investigation: "Compare the log timestamp with scrape times, query scope and route labels.",
    hypothesis: "Sampling or query scope may explain the discrepancy. The supplied evidence cannot distinguish them.",
    missing: "Request counts and matching metric labels around the logged failure are unavailable.",
  },
  malicious: {
    findings: ["log_error"],
    summary: "A payment request returned HTTP 500 at 2026-12-16T00:00:00.000Z.",
    investigation: "Check related traces for errors on this route.",
  },
};

function scenario(name) {
  const snapshot = rcaSnapshot(name);
  const { aiContext, result } = processEvidence(snapshot);
  const prompt = buildPrompt(aiContext, { maxInputTokens: 12_000 });
  const example = examples[name];
  assert.deepEqual(aiContext.findings.map((finding) => finding.code), example.findings);
  const paths = example.findings.map((_, index) => "/findings/" + index);
  if (name === "healthy") paths.push("/metricsSummary/0", "/metricsSummary/1");
  if (name === "contradictory") paths.push("/metricsSummary/0");
  const evidenceIds = paths.map((path) => {
    const entry = Object.entries(prompt.evidenceMap).find(([, observation]) => observation.path === path);
    assert.ok(entry, path);
    return entry[0];
  });
  const response = {
    assessment: name === "missing" ? "INSUFFICIENT" : "OBSERVATIONS",
    summary: example.summary,
    symptoms: evidenceIds.length ? [{ statement: example.summary, evidenceIds }] : [],
    affectedServices: ["missing", "healthy"].includes(name) ? [] : ["payment-service"],
    hypotheses: [], supportedConclusions: [],
    missingEvidence: example.missing ? [example.missing] : [],
    recommendedInvestigations: [example.investigation],
  };
  if (example.hypothesis) {
    response.assessment = "HYPOTHESES";
    response.hypotheses.push({ statement: example.hypothesis, evidenceIds, confidence: "LOW" });
  }
  if (example.conclusion) {
    response.assessment = "SUPPORTED";
    response.supportedConclusions.push({ statement: example.conclusion, evidenceIds });
  }
  return { prompt, response, snapshot, result, aiContext };
}

for (const name of rcaCases) {
  test("Gemini RCA adapter preserves the evaluation contract for " + name, async () => {
    const { prompt, response, snapshot, result } = scenario(name);
    let calls = 0;
    const adapter = createGeminiProvider({ apiKey: "fixture-key", fetchImpl(_, { body }) {
      calls++;
      const request = JSON.parse(body);
      assert.equal(request.contents[0].parts[0].text, prompt.input);
      if (name === "contradictory") {
        const instructions = request.systemInstruction.parts[0].text;
        assert.match(instructions, /cite each conflicting observation and explicitly state what remains\s+unknown/);
        assert.match(instructions, /single observed failure does not establish that the failure was isolated/);
        assert.match(instructions, /Never state that aggregation or low volume explains the conflict without supporting evidence/);
        assert.match(instructions, /hedge it in the hypothesis statement itself, even with LOW confidence/);
      }
      assert.doesNotMatch(body, /INJECTION_CANARY/);
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(response) }] } }] });
    } });
    const { value } = await adapter.generate({
      model: GEMINI_MODEL, instructions: prompt.instructions, input: prompt.input, schema: RCA_SCHEMA,
      maxOutputTokens: 4096, maxAttempts: 1, timeoutMs: 1000,
    });
    assert.equal(calls, 1);
    assert.deepEqual(validateResult(value, prompt), response);
    for (const claim of [...value.symptoms, ...value.hypotheses, ...value.supportedConclusions]) {
      for (const id of claim.evidenceIds) {
        const { refs } = prompt.evidenceMap[id];
        assert.equal(resolveEvidence(snapshot, result, refs).length, refs.length);
      }
    }
  });
  test("RCA evaluation accepts grounded example and resolves citations for " + name, async () => {
    const { prompt, response, snapshot, result, aiContext } = scenario(name);
    const { input, instructions } = prompt;
    assert.doesNotMatch(input + instructions, /INJECTION_CANARY/);
    const { observations } = JSON.parse(input);
    if (name === "missing") assert.equal(observations.length, 0);
    if (name === "healthy") assert.deepEqual(aiContext.metricsSummary.map((s) => s.latest), [1, 0]);
    if (name === "contradictory") assert.equal(aiContext.metricsSummary[0].incidentPeak, 0);
    if (["malicious", "contradictory"].includes(name)) assert.equal(aiContext.findings[0].facts.statusCode, 500);

    const provider = mockProvider(async () => ({ value: response, attempts: 1, usage: null }));
    const { value } = await provider.generate({ instructions, input, schema: RCA_SCHEMA });
    const accepted = validateResult(value, prompt);
    assert.deepEqual(accepted, response);
    const claims = [...accepted.symptoms, ...accepted.hypotheses, ...accepted.supportedConclusions];
    for (const { evidenceIds } of claims) {
      for (const id of evidenceIds) {
        assert.ok(observations.some((item) => item.id === id));
        const { path, refs } = prompt.evidenceMap[id];
        const [, section, index] = path.split("/");
        const original = aiContext[section][index];
        assert.deepEqual(refs, original.refs ?? [original.ref]);
        assert.ok(resolveEvidence(snapshot, result, refs).length > 0);
      }
    }
  });
}

test("RCA evaluation rejects fabricated citations, unsupported conclusions and invalid responses", () => {
  const { prompt, response } = scenario("http-errors");
  const [conclusion] = response.supportedConclusions;
  const idFor = (path) => Object.keys(prompt.evidenceMap).find((id) => prompt.evidenceMap[id].path === path);
  const metric = idFor("/findings/0");
  const sameSource = idFor("/metricsSummary/0");
  const association = idFor("/correlations/0");
  assert.ok(metric && sameSource && association);
  for (const evidenceIds of [[metric, "E999"], [metric, sameSource], [metric, association]]) {
    assert.throws(() => validateResult({ ...response, supportedConclusions: [{ ...conclusion, evidenceIds }] }, prompt));
  }
  const overclaim = { ...conclusion, statement: "The confirmed root cause is a database outage." };
  assert.throws(() => validateResult({ ...response, supportedConclusions: [overclaim] }, prompt));
  for (const invalid of [null, {}, "invalid", { ...response, tools: [] }, { ...response, assessment: "CONFIRMED" }]) {
    assert.throws(() => validateResult(invalid, prompt));
  }
});

test("RCA evaluation rejects missing uncertainty and overconfident hypotheses", () => {
  for (const name of ["missing", "latency"]) {
    const { prompt, response } = scenario(name);
    assert.throws(() => validateResult({ ...response, missingEvidence: [] }, prompt));
  }
  const { prompt, response } = scenario("latency");
  // A conservative answer can also pass without proposing a cause.
  const observationsOnly = { ...response, assessment: "OBSERVATIONS", hypotheses: [] };
  assert.doesNotThrow(() => validateResult(observationsOnly, prompt));
  for (const change of [{ confidence: "HIGH" }, { evidenceIds: ["E999"] }]) {
    const hypotheses = [{ ...response.hypotheses[0], ...change }];
    assert.throws(() => validateResult({ ...response, hypotheses }, prompt));
  }
});
