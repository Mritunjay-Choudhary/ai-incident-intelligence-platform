import pg from "pg";
import { demoConfiguration } from "./config.js";
import { demoData, verifyDemoDatabase } from "./database.js";
import { createDemoServer } from "./server.js";

let pool;
try {
  const config = demoConfiguration(process.env);
  pool = new pg.Pool(config.database);
  pool.on("error", () => console.error("Demonstration database connection lost"));
  await verifyDemoDatabase(pool);
  const server = createDemoServer(demoData(pool), config.origin);
  await new Promise((resolve, reject) => {
    server.once("error", reject).listen(config.port, "0.0.0.0", resolve);
  });
  console.log("Demonstration API ready");

  function shutdown() {
    server.close(() => void pool.end());
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
} catch {
  console.error("Demonstration API could not start. Check the demonstration service configuration and database grants.");
  await pool?.end().catch(() => {});
  process.exitCode = 1;
}
