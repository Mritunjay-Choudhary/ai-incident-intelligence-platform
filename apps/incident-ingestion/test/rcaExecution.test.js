import assert from "node:assert/strict";
import test from "node:test";
import { processEvidence } from "../src/analysis/process.js";
import { digest } from "../src/analysis/identity.js";
import { fromEnvironment, GEMINI_MODEL, OPENAI_MODEL } from "../src/rca/config.js";
import { createGeminiProvider } from "../src/rca/gemini.js";
import { mockProvider, ProviderError, RCA_SCHEMA } from "../src/rca/contracts.js";
import { runRca } from "../src/rca/execute.js";
import { buildPrompt } from "../src/rca/prompt.js";
import { createOpenAIProvider } from "../src/rca/openai.js";
import { rcaSnapshot } from "../fixtures/rca.js";

const id = "11111111-1111-4111-8111-111111111111";
const settings = { model: "fixture" };
const usage = { inputTokens: 1400, outputTokens: 200, totalTokens: 1600 };
const result = {
  assessment: "OBSERVATIONS", summary: "Sampled errors increased.",
  symptoms: [{ statement: "Payment errors increased.", evidenceIds: ["E1"] }],
  hypotheses: [], affectedServices: ["payment-service"], supportedConclusions: [],
  missingEvidence: [], recommendedInvestigations: ["Check requests around onset."],
};
const success = () => ({ value: structuredClone(result), attempts: 1, usage });
const geminiSettings = fromEnvironment({ RCA_PROVIDER: "gemini", RCA_GEMINI_MODEL: GEMINI_MODEL });

function harness(generate = success, lockDelay = () => 0) {
  const evidence = { id, ...processEvidence(rcaSnapshot("http-errors")) };
  const rows = new Map();
  const calls = [];
  let now = Date.UTC(2026, 11, 16);
  const provider = mockProvider((request) => {
    calls.push(request);
    return generate(request);
  });
  const table = {
    async createMany({ data: [row], skipDuplicates }) {
      assert.equal(skipDuplicates, true);
      if (rows.has(row.requestHash)) return { count: 0 };
      rows.set(row.requestHash, structuredClone({
        ...row, id: rows.size + 1, state: "RESERVED", reservations: 1, attempts: 0,
      }));
      return { count: 1 };
    },
    async findUniqueOrThrow({ where }) {
      return structuredClone(rows.get(where.requestHash));
    },
    async updateMany({ where, data }) {
      const row = rows.get(where.requestHash);
      if (row.state !== where.state || row.claimToken !== where.claimToken ||
          (where.leaseExpiresAt?.gt && row.leaseExpiresAt <= where.leaseExpiresAt.gt) ||
          (where.leaseExpiresAt?.lte && row.leaseExpiresAt > where.leaseExpiresAt.lte)) return { count: 0 };
      const reservations = row.reservations + (data.reservations?.increment ?? 0);
      Object.assign(row, structuredClone(data), { reservations });
      return { count: 1 };
    },
  };
  const prisma = {
    $transaction: (operation) => operation(prisma),
    async $queryRaw(_query, requestHash) {
      now += lockDelay(rows.get(requestHash).state);
    },
    incidentRootCauseAnalysis: table,
    incidentEvidenceAnalysis: {
      async findUniqueOrThrow({ where, select }) {
        assert.equal(where.id, id);
        assert.equal(select.result, undefined);
        return evidence;
      },
    },
  };
  return {
    rows, table, evidence, calls, advance: (ms) => { now += ms; },
    run: (options = settings, adapter = provider) => runRca(prisma, id, adapter, options, () => now),
  };
}

test("RCA clocks the lease after acquiring the request lock", async () => {
  const expiredReservation = harness(success, state => state === "RESERVED" ? 30_001 : 0);
  assert.equal((await expiredReservation.run()).state, "RESERVED");
  assert.equal(expiredReservation.calls.length, 0);

  const expiredDispatch = harness(success, state => state === "IN_FLIGHT" ? 40_000 : 0);
  const expired = await expiredDispatch.run({ ...settings, timeoutMs: 100, maxAttempts: 1 });
  assert.equal(expired.state, "UNCERTAIN");
  assert.equal(expired.failureCode, "dispatch_expired");
  assert.equal(expired.result, undefined);
  assert.equal(expiredDispatch.calls.length, 1);
});

test("RCA races reserve before dispatch and reuse a single validated result without changing evidence", async () => {
  const pending = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const h = harness(() => {
    entered.resolve();
    return pending.promise;
  });
  const original = structuredClone(h.evidence);
  const first = h.run();
  await entered.promise;
  const contenders = await Promise.all(Array.from({ length: 12 }, () => h.run()));
  assert.ok(contenders.every((row) => row.state === "IN_FLIGHT"));
  pending.resolve(success());
  const row = await first;
  assert.equal(row.state, "COMPLETED");
  assert.deepEqual(row.result, result);
  assert.deepEqual(row.usage, usage);
  assert.equal(row.claimToken, null);
  assert.equal(row.evidenceMap.E1.path, "/findings/0");
  assert.deepEqual(row.evidenceMap.E1.refs, original.aiContext.findings[0].refs);
  assert.deepEqual(await h.run(), row);
  assert.equal(h.calls.length, 1);
  assert.equal(h.rows.size, 1);
  assert.deepEqual(h.evidence, original);
});

test("Gemini RCA creates its own identity, coalesces concurrent dispatch and persists thinking usage", async () => {
  const h = harness();
  const other = await h.run({ model: GEMINI_MODEL });
  const source = structuredClone(h.evidence);
  let requests = 0;
  const provider = createGeminiProvider({ apiKey: "fixture-key", fetchImpl: async () => {
    requests++;
    return Response.json({
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(result) }] } }],
      usageMetadata: { promptTokenCount: 1400, candidatesTokenCount: 175, thoughtsTokenCount: 25, totalTokenCount: 1600 },
    });
  } });
  const rows = await Promise.all(Array.from({ length: 8 }, () => h.run(geminiSettings, provider)));
  const row = await h.run(geminiSettings, provider);
  assert.ok(rows.every((candidate) => candidate.id === row.id));
  assert.notEqual(row.requestHash, other.requestHash);
  assert.equal(row.provider, "gemini");
  assert.equal(row.model, GEMINI_MODEL);
  assert.equal(row.state, "COMPLETED");
  assert.equal(row.budget.method, "utf8_bytes");
  assert.deepEqual(row.usage, { ...usage, thinkingTokens: 25 });
  assert.deepEqual(h.evidence, source);
  assert.equal(requests, 1);
  assert.throws(() => fromEnvironment({ RCA_PROVIDER: "gemini", RCA_OPENAI_MODEL: OPENAI_MODEL }));
  assert.throws(() => fromEnvironment({ RCA_PROVIDER: "auto", RCA_OPENAI_MODEL: OPENAI_MODEL }));
});

test("Gemini RCA persists an uncertain timeout and rejects invented citations without fallback", async () => {
  for (const timeout of [true, false]) {
    const h = harness();
    let requests = 0;
    const invalid = structuredClone(result);
    invalid.symptoms[0].evidenceIds = ["E999"];
    const provider = createGeminiProvider({ apiKey: "fixture-key", fetchImpl() {
      requests++;
      if (timeout) return new Promise(() => {});
      return Response.json({
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(invalid) }] } }],
      });
    } });
    const options = { ...geminiSettings, timeoutMs: 10 };
    const row = await h.run(options, provider);
    assert.equal(row.state, timeout ? "UNCERTAIN" : "FAILED");
    assert.equal(row.failureCode, timeout ? "timeout" : "invalid_output");
    assert.equal(row.result, undefined);
    assert.deepEqual(await h.run(options, provider), row);
    assert.equal(requests, 1);
  }
});

test("RCA identity binds provider, model, versions, configuration and evidence content without credentials", async () => {
  const h = harness();
  const first = await h.run({ ...settings, apiKey: "ignored" });
  assert.doesNotMatch(JSON.stringify(first), /ignored/);
  assert.equal(first.promptVersion, "1.2.0");
  assert.equal(first.schemaVersion, "1.0.0");
  assert.equal(first.inputVersion, 1);
  assert.equal((await h.run({ ...settings, maxAttempts: 3 })).id, first.id);
  await h.run({ ...settings, model: "other" });
  await h.run({ ...settings, timeoutMs: 100 });
  await h.run({ ...settings, maxOutputTokens: 256 });
  await h.run(settings, { name: "other", generate: success });
  h.evidence.aiContext.metricsSummary[0].latest = 42;
  await h.run();
  assert.equal(h.rows.size, 6);
  assert.equal(h.calls.length, 5);
});

test("RCA prompt version changes identity and preserves earlier completed and uncertain records", async () => {
  const h = harness();
  const prompt = buildPrompt(h.evidence.aiContext);
  const insert = h.table.createMany;
  const { instructions, input } = prompt;
  const prior = [];
  h.table.createMany = (args) => {
    if (!prior.length) {
      const { requestHash, claimToken, leaseExpiresAt, ...current } = args.data[0];
      const request = { ...current, promptVersion: "1.1.0" };
      const previousHash = digest({ request, aiContext: h.evidence.aiContext, instructions, input, schema: RCA_SCHEMA });
      assert.notEqual(requestHash, previousHash);
      prior.push(
        { ...request, id: "legacy-completed", requestHash: previousHash, state: "COMPLETED", result },
        { ...request, id: "legacy-uncertain", requestHash: "a".repeat(64), state: "UNCERTAIN", failureCode: "timeout" },
      );
      for (const row of prior) h.rows.set(row.requestHash, structuredClone(row));
    }
    return insert(args);
  };
  const completed = await h.run();
  assert.equal(completed.promptVersion, "1.2.0");
  assert.equal(completed.state, "COMPLETED");
  assert.deepEqual(await h.run(), completed);
  for (const row of prior) assert.deepEqual(h.rows.get(row.requestHash), row);
  assert.equal(h.calls.length, 1);
});

test("RCA rejects invalid IDs, unsupported versions, revisions and budgets before reservation", async () => {
  const h = harness();
  await assert.rejects(runRca(null, "invalid"), /UUID/);
  await assert.rejects(h.run({ ...settings, maxInputTokens: 10 }), RangeError);
  h.evidence.inputHash = "different";
  await assert.rejects(h.run(), /Incompatible/);
  h.evidence.inputHash = h.evidence.aiContext.inputHash;
  h.evidence.processorVersion = "1.0.0";
  await assert.rejects(h.run(), /Incompatible/);
  assert.equal(h.rows.size, 0);
  assert.throws(() => fromEnvironment({}));
  for (const change of [{ RCA_OPENAI_MODEL: "unknown" }, { RCA_MAX_ATTEMPTS: "4" },
    { RCA_TIMEOUT_MS: "NaN" }, { RCA_MAX_OUTPUT_TOKENS: "8193" }, { RCA_MAX_INPUT_TOKENS: "-1" }]) {
    assert.throws(() => fromEnvironment({ RCA_OPENAI_MODEL: OPENAI_MODEL, ...change }));
  }
});

test("RCA uses local model encoding and the real adapter with a mocked 429 then structured success", async () => {
  const h = harness();
  const options = fromEnvironment({ RCA_OPENAI_MODEL: OPENAI_MODEL });
  let calls = 0;
  const adapter = createOpenAIProvider({
    apiKey: "fixture-key", sleep: async () => {},
    fetchImpl: async (_, request) => {
      const body = JSON.parse(request.body);
      assert.equal(body.max_output_tokens, options.maxOutputTokens);
      assert.doesNotMatch(request.body, /fixture-key|metricsData|inputHash/);
      if (!calls++) return new Response(null, { status: 429 });
      return Response.json({
        status: "completed", model: body.model,
        output: [{ type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: JSON.stringify(result) }] }],
        usage: { input_tokens: 1400, output_tokens: 200, total_tokens: 1600 },
      });
    },
  });
  const row = await h.run(options, adapter);
  assert.equal(row.state, "COMPLETED");
  assert.equal(row.budget.method, "tokenizer");
  assert.ok(row.budget.estimatedInputTokens < options.maxInputTokens);
  assert.equal(row.attempts, 2);
  assert.deepEqual(row.usage, usage);
  assert.doesNotMatch(JSON.stringify(row), /fixture-key/);
  assert.deepEqual(await h.run(options, adapter), row);
  assert.equal(calls, 2);
});

test("RCA holds uncertain and rejected outcomes without replay and never saves raw errors", async () => {
  for (const [error, state, code] of [
    [new ProviderError("timeout", { uncertain: true }), "UNCERTAIN", "timeout"],
    [new Error("private"), "UNCERTAIN", "unknown_provider_error"],
    [new ProviderError("private"), "UNCERTAIN", "unknown_provider_error"],
    [new ProviderError("refusal", { usage }), "FAILED", "refusal"],
    [new ProviderError("rate_limit", { attempts: 3 }), "FAILED", "rate_limit"],
    [new ProviderError("authentication"), "FAILED", "authentication"],
  ]) {
    const h = harness(() => { throw error; });
    const row = await h.run();
    assert.equal(row.state, state);
    assert.equal(row.failureCode, code);
    assert.equal(row.result, undefined);
    if (error.usage) assert.deepEqual(row.usage, usage);
    assert.doesNotMatch(JSON.stringify(row), /private/);
    h.advance(500000);
    assert.deepEqual(await h.run(), row);
    assert.equal(h.calls.length, 1);
  }
});

test("RCA retains usage but discards invalid citations and over-budget output", async () => {
  for (const options of [settings, { ...settings, maxOutputTokens: 100 }]) {
    const h = harness(() => {
      const response = success();
      if (options === settings) response.value.symptoms[0].evidenceIds = ["private"];
      return response;
    });
    const row = await h.run(options);
    assert.equal(row.failureCode, "invalid_output");
    assert.equal(row.state, "FAILED");
    assert.deepEqual(row.usage, usage);
    assert.doesNotMatch(JSON.stringify(row), /private/);
  }
});

test("RCA discards arbitrary provider metadata and handles malformed envelopes", async () => {
  for (const response of [null, { ...success(), usage: { inputTokens: "private" } },
    { ...success(), attempts: 4 }]) {
    const row = await harness(() => response).run();
    assert.equal(row.failureCode, "invalid_output");
    assert.doesNotMatch(JSON.stringify(row), /private/);
  }
  const failure = await harness(() => {
    throw new ProviderError("incomplete", { usage: { ...usage, prompt: "private" } });
  }).run();
  assert.deepEqual(failure.usage, usage);
  assert.equal(failure.failureCode, "incomplete");
});

test("RCA reclaims an abandoned reservation exactly once under contention and fences a stale owner", async () => {
  const h = harness();
  const insert = h.table.createMany;
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  h.table.createMany = async (args) => {
    const inserted = await insert(args);
    if (inserted.count) {
      paused.resolve();
      await resume.promise;
    }
    return inserted;
  };
  const stale = h.run();
  await paused.promise;
  assert.equal((await h.run()).state, "RESERVED");
  h.advance(31000);
  await Promise.all([h.run(), h.run(), h.run()]);
  resume.resolve();
  const row = await stale;
  assert.equal(row.reservations, 2);
  assert.equal(row.state, "COMPLETED");
  assert.equal(h.calls.length, 1);
});

test("RCA bounds interrupted reservations and never calls after exhaustion", async () => {
  const h = harness();
  const update = h.table.updateMany;
  h.table.updateMany = (args) => {
    if (args.data.state === "IN_FLIGHT") throw new Error("interrupted");
    return update(args);
  };
  for (let i = 0; i < 3; i++) {
    await assert.rejects(h.run(), /interrupted/);
    h.advance(31000);
  }
  assert.equal((await h.run()).failureCode, "reservation_exhausted");
  assert.equal(h.calls.length, 0);
});

test("RCA expired dispatch becomes uncertain and a late owner cannot overwrite it", async () => {
  const h = harness(async () => {
    h.advance(500000);
    assert.equal((await h.run()).state, "UNCERTAIN");
    return success();
  });
  const row = await h.run();
  assert.equal(row.failureCode, "dispatch_expired");
  assert.equal(row.result, undefined);
  assert.equal(h.calls.length, 1);
});

test("a late RCA result cannot race its expired dispatch lease even without a contender", async () => {
  const h = harness(() => {
    h.advance(500000);
    return success();
  });
  const row = await h.run();
  assert.equal(row.state, "UNCERTAIN");
  assert.equal(row.failureCode, "dispatch_expired");
  assert.equal(row.result, undefined);
  assert.deepEqual(await h.run(), row);
  assert.equal(h.calls.length, 1);
});

test("RCA tolerates commit acknowledgement loss and retries only persistence", async () => {
  for (const mode of ["after", "before", "persistent"]) {
    const h = harness();
    const update = h.table.updateMany;
    let attempts = 0;
    h.table.updateMany = async (args) => {
      if (args.data.state === "COMPLETED" && (++attempts === 1 || mode === "persistent")) {
        if (mode === "after") await update(args);
        throw new Error("unavailable");
      }
      return update(args);
    };
    const row = await h.run();
    assert.equal(row.state, mode === "persistent" ? "UNCERTAIN" : "COMPLETED");
    assert.deepEqual(await h.run(), row);
    assert.equal(attempts, 2);
    assert.equal(h.calls.length, 1);
  }
});
