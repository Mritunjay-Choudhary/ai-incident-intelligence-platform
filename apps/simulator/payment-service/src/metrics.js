import { Counter, Gauge, Histogram, Registry } from "prom-client";
import { faultControls } from "./faults.js";

const metricsRegistry = new Registry();

const simulatorInstance = new Gauge({
  name: "payment_simulator_instance_info",
  help: "Identity of the currently running payment simulator process",
  labelNames: ["boot_id"],
  registers: [metricsRegistry],
});
simulatorInstance.set({ boot_id: faultControls.instanceId }, 1);

const httpRequestsTotal = new Counter({
  name: "http_requests_total",
  help: "Total number of completed HTTP requests",
  labelNames: ["method", "route", "status_code"],
  registers: [metricsRegistry],
});

const httpRequestDuration = new Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: ["method", "route", "status_code"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

const httpRequestsInProgress = new Gauge({
  name: "http_requests_in_progress",
  help: "Number of HTTP requests currently being processed",
  registers: [metricsRegistry],
});

// Record route templates, never raw URLs or request IDs, as metric labels.
export function metricsMiddleware(req, res, next) {
  if (req.path === "/metrics") {
    return next();
  }

  const startedAt = process.hrtime.bigint();
  let requestIsActive = true;
  httpRequestsInProgress.inc();

  function finishRequest(completed) {
    if (!requestIsActive) {
      return;
    }

    requestIsActive = false;
    httpRequestsInProgress.dec();

    if (!completed) {
      return;
    }

    const routePath = req.route?.path;
    const route = routePath
      ? `${req.baseUrl}${Array.isArray(routePath) ? routePath.join("|") : routePath}`
      : "unmatched";
    const labels = {
      method: req.method,
      route,
      status_code: String(res.statusCode),
    };
    const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;

    httpRequestsTotal.inc(labels);
    httpRequestDuration.observe(labels, durationSeconds);
  }

  res.once("finish", () => finishRequest(true));
  res.once("close", () => finishRequest(false));
  next();
}

// Export as a middleware handler so the app can register it as GET /metrics.
export async function metricsHandler(req, res, next) {
  try {
    res.setHeader("Content-Type", metricsRegistry.contentType);
    res.end(await metricsRegistry.metrics());
  } catch (error) {
    next(error);
  }
}
