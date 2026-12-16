export const OPENAI_MODEL = "gpt-5.4-mini-2026-03-17";
export const GEMINI_MODEL = "gemini-3.8-flash";
export const GEMINI_THINKING_LEVEL = "LOW";

function limit(raw, fallback, min, max) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError("Invalid RCA limits");
  }
  return value;
}

// Only non-secret fields cross into request identity and storage.
export function configuration(provider, options) {
  const { model, maxInputTokens, maxOutputTokens, timeoutMs, maxAttempts } = options;
  if (typeof provider !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(provider) || typeof model !== "string" ||
      !/^[a-zA-Z0-9._-]{1,100}$/.test(model) || (provider === "openai" && model !== OPENAI_MODEL) ||
      (provider === "gemini" && model !== GEMINI_MODEL)) {
    throw new TypeError("Invalid RCA provider or model");
  }
  return {
    model,
    maxInputTokens: limit(maxInputTokens, 12000, 1, 32000),
    maxOutputTokens: limit(maxOutputTokens, 4096, 16, 8192),
    timeoutMs: limit(timeoutMs, 30000, 1, 120000),
    maxAttempts: limit(maxAttempts, 3, 1, 3),
    tokenizer: provider === "openai" ? "o200k_base" : "utf8_bytes",
    ...(provider === "gemini" && { thinkingLevel: GEMINI_THINKING_LEVEL, requestFormatVersion: 1 }),
  };
}

export function fromEnvironment(env) {
  const provider = env.RCA_PROVIDER ?? "openai";
  if (provider !== "openai" && provider !== "gemini") throw new TypeError("Invalid RCA_PROVIDER");
  return configuration(provider, {
    model: provider === "gemini" ? env.RCA_GEMINI_MODEL : env.RCA_OPENAI_MODEL,
    maxInputTokens: env.RCA_MAX_INPUT_TOKENS,
    maxOutputTokens: env.RCA_MAX_OUTPUT_TOKENS,
    timeoutMs: env.RCA_TIMEOUT_MS,
    maxAttempts: env.RCA_MAX_ATTEMPTS,
  });
}
