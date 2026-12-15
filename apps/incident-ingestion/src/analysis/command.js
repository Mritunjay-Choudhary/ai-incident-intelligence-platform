import { disconnectDatabase, prisma } from "../config/database.js";
import { isUuid } from "./process.js";
import { processCollection } from "./persistence.js";

const [collectionId, ...extra] = process.argv.slice(2);
try {
  if (!isUuid(collectionId) || extra.length) {
    console.error("Usage: npm run analyze -- <collectionId UUID>");
    process.exitCode = 2;
  } else {
    const row = await processCollection(prisma, collectionId);
    console.log(JSON.stringify({
      analysisId: row.id, collectionId: row.collectionId, processorVersion: row.processorVersion,
      inputHash: row.inputHash, contextBytes: Buffer.byteLength(JSON.stringify(row.aiContext)),
    }));
  }
} catch (error) {
  console.error(error.code === "P2025" ? "Collection or analysis unavailable" : "Evidence analysis failed");
  process.exitCode = 1;
} finally {
  await disconnectDatabase();
}
