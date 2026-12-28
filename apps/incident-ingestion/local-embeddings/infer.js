import { fileURLToPath } from "node:url";
import { modelRoot, runtimeVersion, verifyFiles } from "./manifest.js";

// Isolate inference from the application environment. Provisioning is a separate command.
globalThis.fetch = async () => { throw new Error("Network disabled"); };
process.once("message", async text => {
  let code = "MODEL_UNAVAILABLE";
  try {
    await verifyFiles();
    const { env, pipeline } = await import("@huggingface/transformers");
    if (env.version !== runtimeVersion) throw new Error("Incompatible runtime");
    Object.assign(env, {
      allowRemoteModels: false, allowLocalModels: true, localModelPath: fileURLToPath(modelRoot),
      useFSCache: false, useBrowserCache: false, useCustomCache: false,
    });
    const extractor = await pipeline("feature-extraction", "pinned", {
      local_files_only: true, device: "cpu", dtype: "q8",
      session_options: { interOpNumThreads: 1, intraOpNumThreads: 1 },
    });
    code = "EMBEDDING_FAILED";
    const vector = await extractor(text, { pooling: "mean", normalize: true });
    process.send({ vector: Array.from(vector.data) });
  } catch {
    process.send({ code });
  }
});
