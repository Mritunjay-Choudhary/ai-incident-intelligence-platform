import { setTimeout as wait } from "node:timers/promises";
import { isUuid } from "../analysis/process.js";
import { disconnectDatabase, prisma } from "../config/database.js";
import { createContextQueue } from "../queue/contextQueue.js";
import { recoverCollectionDispatch } from "./contextFinalization.js";
import { recoverPipelineStage } from "./pipelineStages.js";

export async function runRecovery([kind, id, count, ...extra]) {
  const expectedAttempts = Number(count);
  if (extra.length === 0 && /^[1-9][0-9]*$/.test(count) && Number.isSafeInteger(expectedAttempts)) {
    if (kind === "stage" && /^[a-f0-9]{64}$/.test(id)) {
      return recoverPipelineStage(prisma, id, expectedAttempts);
    }
    if (kind === "collection" && isUuid(id)) {
      const { queue, connection } = createContextQueue();
      queue.on("error", () => {});
      try {
        await Promise.race([
          queue.waitUntilReady(),
          wait(5_000, undefined, { ref: false }).then(() => { throw new Error("Queue unavailable"); }),
        ]);
        return await recoverCollectionDispatch(prisma, queue, {
          collectionId: id, expectedAttemptCount: expectedAttempts,
        });
      } finally {
        try {
          await queue.close();
        } finally {
          connection.disconnect();
        }
      }
    }
  }
  return null;
}

if (import.meta.main) {
  try {
    const recovered = await runRecovery(process.argv.slice(2));
    if (recovered === null) {
      console.error("Usage: npm run recover -- collection <collection UUID> <dispatch attempts> | stage <stage ID> <attempts>");
      process.exitCode = 2;
    } else {
      console.log(recovered ? "Recovery scheduled" : "Recovery guard did not match");
      process.exitCode = recovered ? 0 : 1;
    }
  } catch {
    console.error("Recovery dependency unavailable");
    process.exitCode = 1;
  } finally {
    await disconnectDatabase().catch(() => { process.exitCode = 1; });
  }
}
