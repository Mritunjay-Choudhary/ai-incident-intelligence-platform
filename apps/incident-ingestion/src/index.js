
import express from "express";
import alertsRouter from "./routes/alerts.js";
import { dashboardRouter } from "./dashboard/router.js";

import {
  connectDatabase,
  disconnectDatabase,
  prisma,
} from "./config/database.js";

const app = express();

const port = Number.parseInt(process.env.PORT ?? "3002", 10);

app.use("/api/v1/dashboard", dashboardRouter(prisma));
app.use(express.json());
app.use("/api/v1/alerts", alertsRouter);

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
  } catch (error) {
    console.error("Readiness check failed:", error.message);

    response.status(503).json({
      service: "incident-ingestion",
      status: "not_ready",
      database: "disconnected",
    });
  }
});

app.use((error, _request, response, next) => {
  if (error instanceof SyntaxError && error.status === 400 && "body" in error) {
    return response.status(400).json({
      error: "Malformed JSON request body",
    });
  }

  return next(error);
});

let server;

async function startServer() {
  try {
    await connectDatabase();

    server = app.listen(port, () => {
      console.log(
        `Incident ingestion service listening on port ${port}`
      );
    });
  } catch (error) {
    console.error("Failed to start incident ingestion:", error);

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
      console.error("HTTP server shutdown failed:", error);
      process.exitCode = 1;
    }

    try {
      await disconnectDatabase();
      console.log("Incident ingestion shutdown completed");
    } catch (disconnectError) {
      console.error("Database disconnect failed:", disconnectError);
      process.exitCode = 1;
    }

    process.exit();
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

startServer();
