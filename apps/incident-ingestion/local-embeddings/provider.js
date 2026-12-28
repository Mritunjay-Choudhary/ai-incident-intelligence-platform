import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { revision, runtimeVersion } from "./manifest.js";

export const model = "Xenova/all-MiniLM-L6-v2@" + revision;
export const provider = "transformers.js@" + runtimeVersion + "/mean/q8";

const failure = code => Object.assign(new Error(code), { code });

// Native inference runs in a disposable child so a stalled kernel can be stopped.
// Only the bounded text enters the child. Never pass database or provider credentials.
export async function embed(text) {
  if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > 2048) {
    throw failure("EMBEDDING_FAILED");
  }
  return new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(new URL("./infer.js", import.meta.url)), [], {
      stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
      execArgv: [],
    });
    let settled = false;
    const timer = setTimeout(() => finish(), 15_000);
    function finish(reply) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      const values = reply?.vector;
      if (Array.isArray(values) && values.length === 384 && values.every(Number.isFinite) &&
          Math.abs(Math.hypot(...values) - 1) < 0.00001) return resolve(values);
      reject(failure(reply?.code === "MODEL_UNAVAILABLE" ? "MODEL_UNAVAILABLE" : "EMBEDDING_FAILED"));
    }
    child.once("error", () => finish());
    child.once("exit", () => finish());
    child.once("message", finish);
    child.send(text);
  });
}
