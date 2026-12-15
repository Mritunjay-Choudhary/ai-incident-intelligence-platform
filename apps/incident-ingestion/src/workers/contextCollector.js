export function serializeWindow(window) {
  return { start: window.start.toISOString(), end: window.end.toISOString() };
}

export function collectionError(code, message, retryable = false, partial = false) {
  return { code, message, retryable, partial };
}

export function positiveInteger(env, name, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new Error(`${name} must be a positive integer up to ${maximum}`);
  }
  return value;
}

export function collectorBaseUrl(env, name, fallback) {
  let url;
  try {
    url = new URL(env[name] || fallback);
  } catch {
    throw new Error(`${name} must be a valid absolute URL`);
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname ||
      url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTP(S) URL without credentials, query, or fragment`);
  }
  return url.href.replace(/\/$/, "");
}

export function retryableHttpStatus(status) {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

export function shouldRetryCollectionError(error) {
  if (!error) return false;
  if (typeof error.retryable === "boolean") return error.retryable;
  // Older snapshots lack retry classification and may contain source placeholders.
  if (Array.isArray(error.errors)) return error.errors.some(shouldRetryCollectionError);
  if (/^http_\d{3}$/.test(error.code)) return retryableHttpStatus(Number(error.code.slice(5)));
  return /^(collector_not_implemented|request_timeout|prometheus_request_failed|[A-Z][A-Z0-9_]*)$/.test(error.code);
}

async function readResponseText(response, maxResponseBytes) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const body = await response.text();
    return Buffer.byteLength(body) <= maxResponseBytes ? body : null;
  }
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxResponseBytes) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

export async function fetchCollectorJson(url, { fetchImpl, timeoutMs, maxResponseBytes }) {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal, redirect: "error" });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { error: collectionError(`http_${response.status}`, "Collector backend returned a non-success HTTP status", retryableHttpStatus(response.status)) };
    }
    const text = await readResponseText(response, maxResponseBytes);
    if (text === null) {
      return { error: collectionError("response_too_large", "Collector response exceeded the configured size limit") };
    }
    try {
      return { body: JSON.parse(text) };
    } catch {
      return { error: collectionError("malformed_json", "Collector backend returned malformed JSON") };
    }
  } catch {
    return { error: signal.aborted
      ? collectionError("request_timeout", "Collector request timed out", true)
      : collectionError("request_failed", "Collector request failed", true) };
  } finally {
    clearTimeout(timer);
  }
}
