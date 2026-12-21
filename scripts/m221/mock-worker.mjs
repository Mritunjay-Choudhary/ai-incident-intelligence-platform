import { setTimeout as wait } from "node:timers/promises";
import { mockProvider } from "../src/rca/contracts.js";
import { pipelineConfiguration } from "../src/workers/pipelineStages.js";
import { startWorker } from "../src/workers/contextWorker.js";
import { mockResult } from "./mock-result.mjs";

const target = "postgresql://postgres:m221-disposable@postgres:5432/m221_pipeline";
if (process.env.DATABASE_URL !== target || process.env.DIRECT_URL !== target) {
  throw new Error("Expected the disposable Milestone 22.1.1 database");
}
const mode = process.env.M221_MODE ?? "mock";
if (!["mock", "disabled"].includes(mode)) throw new Error("Unknown acceptance worker mode");
const policy = mode === "disabled" ? pipelineConfiguration(process.env) : {
  enabled: true, provider: "mock", dailyRequestLimit: 3, concurrency: 1,
  settings: { model: "m221-fixture", maxAttempts: 1, timeoutMs: 30000 },
};

function providerFactory(name) {
  if (name !== "mock") throw new Error("Acceptance forbids external providers");
  return mockProvider(async ({ input }) => {
    console.log("Acceptance mock RCA started");
    await wait(18_000);
    console.log("Acceptance mock RCA finished");
    return { attempts: 1, value: mockResult(input) };
  });
}

await startWorker({ policy, providerFactory });
