import { setTimeout as delay } from "node:timers/promises";
import { GEMINI_MODEL, GEMINI_THINKING_LEVEL } from "./config.js";
import { ProviderError, tokenUsage } from "./contracts.js";
import { boundedRequest, readJson, retryDelay } from "./providerHttp.js";

const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/";

// Project the RCA schema onto Gemini's supported keywords. The executor still
// validates the response against the original schema and evidence map.
export function geminiSchema(schema) {
  const allowed = ["type", "additionalProperties", "required", "enum", "minItems", "maxItems"];
  return Object.fromEntries(Object.entries(schema).flatMap(([key, value]) => {
    if (key === "properties") {
      return [[key, Object.fromEntries(Object.entries(value).map(([name, child]) => [name, geminiSchema(child)]))]];
    }
    if (key === "items") return [[key, geminiSchema(value)]];
    return allowed.includes(key) ? [[key, value]] : [];
  }));
}

function parseResponse(data, attempts) {
  let usage = null;
  const fail = (code) => { throw new ProviderError(code, { attempts, usage }); };
  if (data?.usageMetadata != null) {
    const { promptTokenCount, candidatesTokenCount = 0, thoughtsTokenCount, totalTokenCount } = data.usageMetadata;
    if (!Number.isSafeInteger(candidatesTokenCount) || candidatesTokenCount < 0) fail("malformed_response");
    if (thoughtsTokenCount !== undefined && (!Number.isSafeInteger(thoughtsTokenCount) || thoughtsTokenCount < 0)) {
      fail("malformed_response");
    }
    usage = tokenUsage(promptTokenCount, candidatesTokenCount + (thoughtsTokenCount ?? 0),
      totalTokenCount, thoughtsTokenCount);
    if (!usage) fail("malformed_response");
  }
  if (data?.promptFeedback?.blockReason) fail("refusal");
  if (!Array.isArray(data?.candidates) || data.candidates.length !== 1) fail("malformed_response");
  const [candidate] = data.candidates;
  if (["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "MODEL_ARMOR"]
    .includes(candidate?.finishReason)) fail("refusal");
  if (candidate?.finishReason && candidate.finishReason !== "STOP") fail("incomplete");
  const parts = candidate?.content?.parts;
  if (candidate?.finishReason !== "STOP" || !Array.isArray(parts) || !parts.length ||
      parts.some((part) => typeof part?.text !== "string" ||
        Object.keys(part).some((key) => !["text", "thought", "thoughtSignature"].includes(key)) ||
        (part.thought !== undefined && typeof part.thought !== "boolean"))) fail("malformed_response");
  const answer = parts.filter((part) => !part.thought).map((part) => part.text).join("");
  try {
    return { value: JSON.parse(answer), usage, attempts };
  } catch {
    fail("malformed_response");
  }
}

function exhaustedQuota(error) {
  const details = Array.isArray(error?.details) ? error.details : [];
  return details.some((detail) => {
    if (["BILLING_DISABLED", "QUOTA_EXCEEDED"].includes(detail?.reason)) return true;
    return Array.isArray(detail?.violations) && detail.violations.some((violation) =>
      /perday|daily/i.test(violation?.quotaId ?? "") || [0, "0"].includes(violation?.quotaValue));
  });
}

function retryAfter(response, error, attempts) {
  const details = Array.isArray(error?.details) ? error.details : [];
  const info = details.find((detail) => detail?.["@type"] === "type.googleapis.com/google.rpc.RetryInfo");
  const seconds = typeof info?.retryDelay === "string" && /^(\d+(?:\.\d+)?)s$/.exec(info.retryDelay);
  return Math.max(retryDelay(response.headers.get("retry-after"), attempts), seconds ? Number(seconds[1]) * 1000 : 0);
}

export function createGeminiProvider({ apiKey, fetchImpl = fetch, sleep = delay }) {
  if (typeof apiKey !== "string" || !/^[!-~]{1,512}$/.test(apiKey)) {
    throw new TypeError("Invalid Gemini credentials");
  }

  async function generate({ model, instructions, input, schema, maxOutputTokens, timeoutMs, maxAttempts }) {
    if (model !== GEMINI_MODEL || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3 ||
        !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000 ||
        !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 8192) {
      throw new TypeError("Invalid Gemini configuration");
    }
    const body = JSON.stringify({
      systemInstruction: { parts: [{ text: instructions }] },
      contents: [{ role: "user", parts: [{ text: input }] }],
      generationConfig: {
        candidateCount: 1, maxOutputTokens, thinkingConfig: { thinkingLevel: GEMINI_THINKING_LEVEL },
        responseFormat: { text: { mimeType: "APPLICATION_JSON", schema: geminiSchema(schema) } },
      },
    });
    return boundedRequest(async (attempts, signal) => {
      const response = await fetchImpl(endpoint + model + ":generateContent", {
        method: "POST", redirect: "error", signal, body,
        headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
      });
      const { status } = response;
      if (status === 429 || status === 400) {
        let error;
        try {
          error = (await readJson(response, attempts))?.error;
        } catch (failure) {
          if (status !== 400 || !(failure instanceof ProviderError)) throw failure;
        }
        if (exhaustedQuota(error)) throw new ProviderError("quota", { attempts });
        if (status === 400) {
          const invalidKey = Array.isArray(error?.details) && error.details.some((detail) =>
            ["API_KEY_INVALID", "API_KEY_EXPIRED", "API_KEY_SERVICE_BLOCKED"].includes(detail?.reason));
          throw new ProviderError(invalidKey ? "authentication" : "rejected", { attempts });
        }
        return { retryMs: retryAfter(response, error, attempts) };
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (status === 408 || status >= 500) throw new ProviderError("server", { attempts, uncertain: true });
        throw new ProviderError(status === 401 || status === 403 ? "authentication" : "rejected", { attempts });
      }
      return parseResponse(await readJson(response, attempts), attempts);
    }, { maxAttempts, timeoutMs, sleep });
  }

  return { name: "gemini", generate };
}
