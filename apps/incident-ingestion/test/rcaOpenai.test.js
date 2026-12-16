import assert from "node:assert/strict";
import test from "node:test";
import { ProviderError, RCA_SCHEMA } from "../src/rca/contracts.js";
import { createOpenAIProvider } from "../src/rca/openai.js";

const request = {
  model: "gpt-5.4-mini-2026-03-17", instructions: "private instructions", input: "private evidence",
  schema: RCA_SCHEMA, maxOutputTokens: 2000, maxAttempts: 3, timeoutMs: 1000,
};
const usage = { inputTokens: 21, outputTokens: 14, totalTokens: 35 };
const value = { summary: "private response" }; // Business validation happens downstream.
const message = {
  type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: JSON.stringify(value) }],
};
const response = {
  status: "completed", model: request.model, output: [{ type: "reasoning" }, message],
  usage: { input_tokens: 21, output_tokens: 14, total_tokens: 35 },
};

function mock(reply) {
  const calls = [];
  const delays = [];
  const provider = createOpenAIProvider({
    apiKey: "fixture",
    fetchImpl(url, options) {
      calls.push({ url, options });
      return reply(calls.length);
    },
    sleep(ms) { delays.push(ms); },
  });
  return { provider, calls, delays };
}

async function fails(reply, code, { uncertain = false, attempts = 1, expectedUsage = null, config = {} } = {}) {
  const { provider, calls, delays } = mock(reply);
  await assert.rejects(provider.generate({ ...request, ...config }), (error) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.code, code);
    assert.equal(error.attempts, attempts);
    assert.equal(error.uncertain, uncertain);
    assert.deepEqual(error.usage, expectedUsage);
    assert.doesNotMatch(error.stack + JSON.stringify(error), /fixture|private/);
    return true;
  });
  assert.equal(calls.length, attempts);
  return { calls, delays };
}

test("Responses POST confines credentials, disables storage and requests strict structured text without tools", async () => {
  const { provider, calls } = mock(() => Response.json(response));
  assert.equal(provider.name, "openai");
  assert.deepEqual(await provider.generate(request), { value, usage, attempts: 1 });
  assert.equal(calls.length, 1);
  const [{ url, options }] = calls;
  assert.equal(url, "https://api.openai.com/v1/responses");
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  assert.equal(options.headers.Authorization, "Bearer fixture");
  assert.deepEqual(JSON.parse(options.body), {
    model: request.model, instructions: request.instructions, input: request.input,
    max_output_tokens: 2000, store: false,
    text: { format: { type: "json_schema", name: "incident_rca", schema: RCA_SCHEMA, strict: true } },
  });
});

test("explicit rate rejection retries with bounded backoff and returns real attempt count", async () => {
  const { provider, delays } = mock((n) => n === 3 ? Response.json(response)
    : new Response(null, { status: 429, headers: { "retry-after": n === 1 ? "1" : "0" } }));
  assert.deepEqual(await provider.generate(request), { value, usage, attempts: 3 });
  assert.deepEqual(delays, [1000, 500]);
  const exhausted = await fails(() => Response.json({ error: { code: "rate_limit_exceeded" } },
    { status: 429 }), "rate_limit", { attempts: 3 });
  assert.deepEqual(exhausted.delays, [250, 500]);
  await fails(() => new Response(null, { status: 429, headers: { "retry-after": "10" } }), "rate_limit");
});

test("quota, authentication and permanent errors are sanitized without retry", async () => {
  await fails(() => Response.json({ error: { code: "insufficient_quota" } }, { status: 429 }), "quota");
  for (const status of [401, 403]) await fails(() => new Response("private", { status }), "authentication");
  await fails(() => new Response("private", { status: 400 }), "rejected");
});

test("transport failures and ambiguous HTTP errors are uncertain without replay", async () => {
  await fails(() => { throw new Error("private"); }, "network", { uncertain: true });
  for (const status of [408, 500, 503]) {
    await fails(() => new Response("private", { status }), "server", { uncertain: true });
  }
});

test("one deadline covers fetch and body reads, including a hung transport", async () => {
  for (const reply of [() => new Promise(() => {}), () => new Response(new ReadableStream())]) {
    const { calls } = await fails(reply, "timeout", { uncertain: true, config: { timeoutMs: 10 } });
    assert.equal(calls[0].options.signal.aborted, true);
  }
});

test("refusal, incomplete and failed statuses keep only reported usage and safe codes", async () => {
  const refusal = { ...message, content: [{ type: "refusal", refusal: "private" }] };
  await fails(() => Response.json({ ...response, output: [refusal] }), "refusal", { expectedUsage: usage });
  for (const [status, code] of [["incomplete", "incomplete"], ["failed", "provider_failed"]]) {
    await fails(() => Response.json({ ...response, status }), code, { expectedUsage: usage });
  }
});

test("malformed, oversized, ambiguous and tool outputs fail closed", async () => {
  await fails(() => new Response("private"), "malformed_response");
  await fails(() => Response.json({ ...response, ignored: "x".repeat(256 * 1024) }), "malformed_response");
  await fails(() => Response.json({ ...response, usage: { ...response.usage, total_tokens: -1 } }),
    "malformed_response");
  for (const overrides of [
    { output: [] }, { model: "unexpected" }, { output: [message, message] },
    { output: [{ type: "function_call" }, message] },
    { output: [{ ...message, content: [{ type: "output_text", text: "private" }] }] },
  ]) {
    await fails(() => Response.json({ ...response, ...overrides }), "malformed_response", { expectedUsage: usage });
  }
});

test("omitted usage stays unknown and invalid provider settings fail before dispatch", async () => {
  assert.throws(() => createOpenAIProvider({ apiKey: " " }), TypeError);
  const { provider, calls } = mock(() => Response.json({ ...response, usage: null }));
  for (const invalid of [{ model: "" }, { maxAttempts: 4 }, { timeoutMs: NaN }, { maxOutputTokens: 0 }]) {
    await assert.rejects(provider.generate({ ...request, ...invalid }), TypeError);
  }
  assert.equal(calls.length, 0);
  assert.equal((await provider.generate(request)).usage, null);
});
