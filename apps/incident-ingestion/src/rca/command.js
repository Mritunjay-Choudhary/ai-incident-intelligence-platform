import { disconnectDatabase, prisma } from "../config/database.js";
import { isUuid } from "../analysis/process.js";
import { fromEnvironment } from "./config.js";
import { runRca } from "./execute.js";
import { createOpenAIProvider } from "./openai.js";
import { createGeminiProvider } from "./gemini.js";

const [id, ...extra] = process.argv.slice(2);
try {
  if (!isUuid(id) || extra.length) {
    console.error("Usage: npm run rca -- <evidenceAnalysisId UUID>");
    process.exitCode = 2;
  } else {
    const settings = fromEnvironment(process.env);
    const provider = process.env.RCA_PROVIDER === "gemini"
      ? createGeminiProvider({ apiKey: process.env.GEMINI_API_KEY })
      : createOpenAIProvider({ apiKey: process.env.OPENAI_API_KEY });
    const row = await runRca(prisma, id, provider, settings);
    console.log(JSON.stringify({
      rcaId: row.id, evidenceAnalysisId: row.evidenceAnalysisId, state: row.state,
      assessment: row.result?.assessment, usage: row.usage, failureCode: row.failureCode,
    }));
    if (row.state !== "COMPLETED") process.exitCode = 1;
  }
} catch (error) {
  console.error(error.code === "P2025" ? "Analysis unavailable" :
    "RCA unavailable. Check configuration, input and stored execution state before retrying.");
  process.exitCode = 1;
} finally {
  await disconnectDatabase();
}
