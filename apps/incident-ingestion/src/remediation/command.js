import { isUuid } from "../analysis/process.js";
import { recommendRemediation } from "./persistence.js";

const [id, ...extra] = process.argv.slice(2);
if (!isUuid(id) || extra.length) {
  console.error("Usage: npm run recommend -- <rcaId UUID>");
  process.exitCode = 2;
} else {
  let disconnect;
  try {
    const { prisma, disconnectDatabase } = await import("../config/database.js");
    disconnect = disconnectDatabase;
    const row = await recommendRemediation(prisma, id);
    console.log(JSON.stringify({
      planId: row.id, rcaId: row.rootCauseAnalysisId, inputHash: row.inputHash,
      engineVersion: row.engineVersion, policyVersion: row.policyVersion, catalogVersion: row.catalogVersion,
      ...row.result,
    }));
  } catch (error) {
    console.error(error.code === "P2025" ? "RCA unavailable" :
      "Recommendation unavailable. Check the database and the completed RCA with its linked evidence.");
    process.exitCode = 1;
  } finally {
    try {
      await disconnect?.();
    } catch {
      console.error("Database shutdown failed");
      process.exitCode = 1;
    }
  }
}
