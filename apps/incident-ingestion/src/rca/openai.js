import { setTimeout as delay } from "node:timers/promises";
import { ProviderError, tokenUsage } from "./contracts.js";

import { boundedRequest, readJson, retryDelay } from "./providerHttp.js";

const endpoint = "https://api.openai.com/v1/responses";
function parseResponse(data, model, attempts) {
  let usage = null;
  function fail(code) {
    throw new ProviderError(code, { attempts, usage });
  }
  if (data?.usage != null) {
    const { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: totalTokens } = data.usage;
    usage = tokenUsage(inputTokens, outputTokens, totalTokens);
    if (!usage) fail("malformed_response");
  }
  if (data?.status === "incomplete" || data?.incomplete_details) fail("incomplete");
  if (data?.status === "failed" || data?.error) fail("provider_failed");
  if (data?.status !== "completed" || data.model !== model || !Array.isArray(data.output)) {
    fail("malformed_response");
  }
  // Reasoning items may precede the message. Never accept tool calls or
  // silently select one of multiple answers.
  const messages = data.output.filter((item) => item?.type !== "reasoning");
  const [message] = messages;
  if (messages.length !== 1 || message?.type !== "message" || message.role !== "assistant"
      || message.status !== "completed" || !Array.isArray(message.content)) fail("malformed_response");
  if (message.content.some((part) => part?.type === "refusal")) fail("refusal");
  const [part] = message.content;
  if (message.content.length !== 1 || part?.type !== "output_text" || typeof part.text !== "string") {
    fail("malformed_response");
  }
  try {
    return { value: JSON.parse(part.text), usage, attempts };
  } catch {
    fail("malformed_response");
  }
}

export function createOpenAIProvider({ apiKey, fetchImpl = fetch, sleep = delay }) {
  if (typeof apiKey !== "string" || !/^[!-~]{1,512}$/.test(apiKey)) {
    throw new TypeError("Invalid OpenAI credentials");
  }

  async function request(body, model, attempts, signal) {
    const response = await fetchImpl(endpoint, {
      method: "POST", redirect: "error", signal, body,
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
    });
    const { status } = response;
    if (status === 429) {
      const error = (await readJson(response, attempts))?.error;
      if (error?.code === "insufficient_quota" || error?.type === "insufficient_quota") {
        throw new ProviderError("quota", { attempts });
      }
      return { retryMs: retryDelay(response.headers.get("retry-after"), attempts) };
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (status === 408 || status >= 500) {
        throw new ProviderError("server", { attempts, uncertain: true });
      }
      throw new ProviderError(status === 401 || status === 403 ? "authentication" : "rejected", { attempts });
    }
    return parseResponse(await readJson(response, attempts), model, attempts);
  }

  async function generate({ model, instructions, input, schema, maxOutputTokens, timeoutMs, maxAttempts }) {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3
        || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000
        || !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 32_768
        || typeof model !== "string" || !model.trim()) throw new TypeError("Invalid provider configuration");
    const body = JSON.stringify({
      model, instructions, input, store: false, max_output_tokens: maxOutputTokens,
      text: { format: { type: "json_schema", name: "incident_rca", strict: true, schema } },
    });
    return boundedRequest((attempts, signal) => request(body, model, attempts, signal),
      { maxAttempts, timeoutMs, sleep });
  }
  return { name: "openai", generate };
}
