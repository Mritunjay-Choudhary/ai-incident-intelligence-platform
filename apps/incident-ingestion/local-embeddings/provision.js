import { mkdir, writeFile } from "node:fs/promises";
import { check, files, modelRoot, revision, verifyFiles } from "./manifest.js";

// This command is the only downloader. No user-controlled URL, credentials or model ID.
async function provision() {
  await mkdir(new URL("pinned/onnx/", modelRoot), { recursive: true });
  for (const [file, size, hash] of files) {
    const response = await fetch("https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/" + revision + "/" + file,
      { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error("Model download failed");
    const bytes = Buffer.alloc(size);
    let position = 0;
    for await (const chunk of response.body) {
      bytes.set(chunk, position);
      position += chunk.length;
    }
    check(bytes.subarray(0, position), size, hash);
    await writeFile(new URL("pinned/" + file, modelRoot), bytes);
  }
  await verifyFiles();
}

try {
  await provision();
  console.log("Verified Xenova/all-MiniLM-L6-v2 revision " + revision);
} catch {
  console.error("MiniLM provisioning failed. Check network access and asset integrity.");
  process.exitCode = 1;
}
