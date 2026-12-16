import assert from "node:assert/strict";
import test from "node:test";
import { GEMINI_MODEL } from "../src/rca/config.js";
import { ProviderError, RCA_SCHEMA } from "../src/rca/contracts.js";
import { createGeminiProvider } from "../src/rca/gemini.js";

const options = {
  model: GEMINI_MODEL, instructions: "fixture instructions", input: "fixture telemetry",
  schema: { ...RCA_SCHEMA, ignoredKeyword: "fixture" }, maxOutputTokens: 128, timeoutMs: 1000, maxAttempts: 3,
};
const counts = { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 10, totalTokenCount: 150 };
const usage = { inputTokens: 100, outputTokens: 50, thinkingTokens: 10, totalTokens: 150 };
const candidate = { finishReason: "STOP", content: { parts: [{ text: "{}" }] } };
const response = { candidates: [candidate], usageMetadata: counts };

function setup(reply) {
  const calls = [];
  const delays = [];
  const provider = createGeminiProvider({ apiKey: "fixture-key",
    fetchImpl(url, request) {
      calls.push({ url, request });
      return reply(calls.length);
    },
    sleep(ms) { delays.push(ms); },
  });
  return { calls, delays, generate: (settings) => provider.generate({ ...options, ...settings }) };
}

async function fails(reply, code, { attempts = 1, uncertain = false, reported = null, timeoutMs = 1000 } = {}) {
  const mock = setup(reply);
  await assert.rejects(mock.generate({ timeoutMs }), (error) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.code, code);
    assert.equal(error.attempts, attempts);
    assert.equal(error.uncertain, uncertain);
    assert.deepEqual(error.usage, reported);
    assert.doesNotMatch(error.stack + JSON.stringify(error), /fixture-key|fixture telemetry|secret body/);
    return true;
  });
  assert.equal(mock.calls.length, attempts);
  return mock;
}

test("Gemini posts structured text, sends the key only in a header and excludes thought text", async () => {
  const parts = [{ text: "internal", thought: true }, { text: '{"ok":' }, { text: "true}", thoughtSignature: "opaque" }];
  const mock = setup(() => Response.json({ ...response, candidates: [{ ...candidate, content: { parts } }] }));
  assert.deepEqual(await mock.generate(), { value: { ok: true }, usage, attempts: 1 });
  const [{ url, request }] = mock.calls;
  assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent");
  assert.equal(request.method, "POST");
  assert.equal(request.redirect, "error");
  assert.equal(request.headers["x-goog-api-key"], "fixture-key");
  assert.deepEqual(JSON.parse(request.body), {
    systemInstruction: { parts: [{ text: options.instructions }] },
    contents: [{ role: "user", parts: [{ text: options.input }] }],
    generationConfig: {
      candidateCount: 1, maxOutputTokens: 128, thinkingConfig: { thinkingLevel: "LOW" },
      responseFormat: { text: { mimeType: "APPLICATION_JSON", schema: RCA_SCHEMA } },
    },
  });
  await assert.rejects(mock.generate({ model: "../invalid" }), TypeError);
  assert.throws(() => createGeminiProvider({ apiKey: "" }), TypeError);
  assert.equal(mock.calls.length, 1);
});

test("Gemini rejects prompt and candidate blocks, truncation and missing candidates", async () => {
  await fails(() => Response.json({ promptFeedback: { blockReason: "SAFETY" } }), "refusal");
  for (const [finishReason, code] of [["SAFETY", "refusal"], ["MAX_TOKENS", "incomplete"], ["OTHER", "incomplete"]]) {
    await fails(() => Response.json({ ...response, candidates: [{ finishReason }] }), code, { reported: usage });
  }
  for (const candidates of [undefined, [], [candidate, candidate], [null]]) {
    await fails(() => Response.json({ ...response, candidates }), "malformed_response", { reported: usage });
  }
});

test("Gemini bounds bytes and rejects malformed JSON, tool parts and invalid counts", async () => {
  await fails(() => new Response("secret body"), "malformed_response");
  await fails(() => Response.json({ excess: "a".repeat(256 * 1024) }), "malformed_response");
  for (const parts of [[{ text: "secret body" }], [{ text: "{}", functionCall: {} }], [{ text: "{}", thought: true }]]) {
    await fails(() => Response.json({ ...response, candidates: [{ ...candidate, content: { parts } }] }),
      "malformed_response", { reported: usage });
  }
  await fails(() => Response.json({ ...response, usageMetadata: { ...counts, thoughtsTokenCount: -1 } }),
    "malformed_response");
  assert.equal((await setup(() => Response.json({ candidates: [candidate] })).generate()).usage, null);
  const noThoughts = { promptTokenCount: 100, candidatesTokenCount: 40, totalTokenCount: 140 };
  assert.deepEqual((await setup(() => Response.json({ ...response, usageMetadata: noThoughts })).generate()).usage,
    { inputTokens: 100, outputTokens: 40, totalTokens: 140 });
});

test("Gemini separates credential failures, rate limits and terminal quota", async () => {
  for (const status of [401, 403]) await fails(() => new Response(null, { status }), "authentication");
  await fails(() => Response.json({ error: { details: [{ reason: "API_KEY_INVALID" }] } }, { status: 400 }),
    "authentication");
  await fails(() => new Response(null, { status: 404 }), "rejected");
  await fails(() => Response.json({ error: { details: [{ violations: [{ quotaId: "RequestsPerDay" }] }] } },
    { status: 429 }), "quota");
  const limited = await fails(() => new Response(null, { status: 429 }), "rate_limit", { attempts: 3 });
  assert.deepEqual(limited.delays, [250, 500]);
  const tooLong = await fails(() => Response.json({
    error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "3s" }] },
  }, { status: 429 }), "rate_limit");
  assert.deepEqual(tooLong.delays, []);
  const recovered = setup((n) => n === 1 ? new Response(null, { status: 429, headers: { "Retry-After": "1" } })
    : Response.json(response));
  assert.equal((await recovered.generate()).attempts, 2);
  assert.deepEqual(recovered.delays, [1000]);
});

test("Gemini transport ambiguity and timed-out response bodies never replay", async () => {
  for (const status of [408, 500, 503]) {
    await fails(() => new Response(null, { status }), "server", { uncertain: true });
  }
  await fails(() => Promise.reject(new Error("secret body")), "network", { uncertain: true });
  for (const reply of [() => new Promise(() => {}), () => new Response(new ReadableStream())]) {
    const { calls } = await fails(reply, "timeout", { timeoutMs: 10, uncertain: true });
    assert.ok(calls[0].request.signal.aborted);
  }
});
