
import express from "express";
import { createServer } from "node:http";
import { alertsRouter } from "./routes/alerts.js";
import { dashboardRouter } from "./dashboard/router.js";
import { persistAlertmanagerPayload } from "./services/alertPersistence.js";

import {
  connectDatabase,
  disconnectDatabase,
  prisma,
} from "./config/database.js";

const app = express();

const port = Number(process.env.PORT ?? "3002");
const host = process.env.INGESTION_HOST ?? "127.0.0.1";

app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  next();
});
app.use("/api/v1/dashboard", dashboardRouter(prisma));
app.use("/api/v1/alerts", alertsRouter(persistAlertmanagerPayload));

// Liveness check: Is the application process running?
app.get("/health", (_request, response) => {
  response.status(200).json({
    service: "incident-ingestion",
    status: "healthy",
  });
});

// Readiness check: Is the application ready to serve requests?
app.get("/ready", async (_request, response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;

    response.status(200).json({
      service: "incident-ingestion",
      status: "ready",
      database: "connected",
    });
  } catch {
    console.error("Ingestion readiness check failed");

    response.status(503).json({
      service: "incident-ingestion",
      status: "not_ready",
      database: "disconnected",
    });
  }
});

app.use((_req, res) => res.status(404).json({ error: "Route unavailable" }));

let server;

async function startServer() {
  try {
    await connectDatabase();

    server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, app);
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    console.log(`Incident ingestion service listening on port ${port}`);
  } catch {
    console.error("Failed to start incident ingestion");

    await disconnectDatabase().catch(() => {});

    process.exitCode = 1;
  }
}

async function shutdown(signal) {
  console.log(`${signal} received. Starting graceful shutdown...`);

  if (!server) {
    await disconnectDatabase().catch(() => {});
    process.exit(0);
  }

  server.close(async (error) => {
    if (error) {
      console.error("HTTP server shutdown failed");
      process.exitCode = 1;
    }

    try {
      await disconnectDatabase();
      console.log("Incident ingestion shutdown completed");
    } catch {
      console.error("Database disconnect failed");
      process.exitCode = 1;
    }

    process.exit();
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

startServer();
