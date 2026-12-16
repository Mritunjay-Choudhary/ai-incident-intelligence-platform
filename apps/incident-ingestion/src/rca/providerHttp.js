import { ProviderError } from "./contracts.js";

const responseLimit = 256 * 1024;

export async function readJson(response, attempts) {
  const chunks = [];
  let bytes = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > responseLimit) throw new ProviderError("malformed_response", { attempts });
      chunks.push(chunk);
    }
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    if (response.status === 429) return null;
    throw new ProviderError("malformed_response", { attempts });
  }
}

export function retryDelay(header, attempts) {
  const minimum = 250 * 2 ** (attempts - 1);
  if (!header) return minimum;
  const ms = Number.isNaN(Number(header)) ? Date.parse(header) - Date.now() : Number(header) * 1000;
  return Number.isNaN(ms) ? minimum : Math.max(minimum, ms);
}

export async function boundedRequest(request, { maxAttempts, timeoutMs, sleep }) {
  // One native fetch per attempt. Only an explicit rate rejection can replay.
  for (let attempts = 1; attempts <= maxAttempts; attempts++) {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ProviderError("timeout", { attempts, uncertain: true }));
      }, timeoutMs);
    });
    let result;
    try {
      result = await Promise.race([request(attempts, controller.signal), deadline]);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError("network", { attempts, uncertain: true });
    } finally {
      clearTimeout(timer);
    }
    if (result.retryMs === undefined) return result;
    if (attempts === maxAttempts || result.retryMs > 2000) throw new ProviderError("rate_limit", { attempts });
    await sleep(result.retryMs);
  }
}
