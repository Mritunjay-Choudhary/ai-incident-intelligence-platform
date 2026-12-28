import "dotenv/config";
import { isUuid } from "../analysis/process.js";
import { runEmbeddingBatch } from "./embeddings.js";
import { retrieveMemory } from "./retrieval.js";

const [command, id, ...extra] = process.argv.slice(2);
const enabled = process.env.INCIDENT_MEMORY_ENABLED === "true";
const profile = process.env.REMEDIATION_TARGET_PROFILE ?? "local";
if (extra.length || !(command === "embed" && !id || command === "search" && isUuid(id))) {
  console.error("Usage: npm run memory -- embed | search <evidenceAnalysisId>");
  process.exitCode = 2;
} else if (!enabled) {
  console.log(JSON.stringify({ status: "DISABLED" }));
} else {
  let disconnect;
  try {
    const db = await import("../config/database.js");
    disconnect = db.disconnectDatabase;
    const result = command === "embed"
      ? await runEmbeddingBatch(db.prisma, { enabled, profile })
      : await retrieveMemory(db.prisma, id, { enabled, profile });
    console.log(JSON.stringify(result));
    if (result.reason === "DATABASE_UNAVAILABLE" || (result.status && result.status !== "OK") || result.failed) {
      process.exitCode = 1;
    }
  } catch {
    console.error("Memory operation unavailable");
    process.exitCode = 1;
  } finally {
    await disconnect?.().catch(() => { process.exitCode = 1; });
  }
}
