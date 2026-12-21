
import { shutdownTracing } from "./tracing.js";
import express from "express"
import "dotenv/config"
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { faultControls, faultState, registerRemediationFaultRoutes } from "./faults.js";
import { metricsHandler, metricsMiddleware } from "./metrics.js";
import { isSpanContextValid, trace } from "@opentelemetry/api";

const app = express();
app.disable("x-powered-by");
const PORT = process.env.PORT || 5001;
const HOST = process.env.SIMULATOR_HOST ?? "127.0.0.1";
const SHUTDOWN_TIMEOUT_MS = 10_000;
let isReady = true;
let shutdownStarted = false;
const loggedErrors = new WeakSet();

function getRouteTemplate(req) {
  const routePath = req.route?.path;

  if (!routePath) {
    return "unmatched";
  }

  const routePaths = Array.isArray(routePath) ? routePath : [routePath];
  if (routePaths.some((path) => typeof path !== "string")) {
    return "unmatched";
  }

  const baseUrl = req.baseUrl || "";
  return `${baseUrl}${routePaths.join("|")}` || "/";
}

function redactSensitiveText(value) {
  return String(value)
    .replace(/(["']?\bauthorization\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:bearer|basic)\s+\S+|\S+)/gi, "$1[REDACTED]")
    .replace(/(["']?\b(?:password|passwd|pwd|token|jwt|secret|api[_-]?key|access[_-]?key|card(?:[_-]?number)?|pan|cvv|cvc)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]")
    .replace(/\b(?:\d[ -]?){13,19}\b/g, "[REDACTED_PAYMENT_NUMBER]")
    .slice(0, 4000);
}

function getOpenTelemetryShutdownErrorDetails(error) {
  const safeErrorCodes = new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "EHOSTUNREACH",
    "ENOTFOUND",
    "EPIPE",
  ]);
  const errors = [];
  const seenErrors = new Set();
  const pendingErrors = [error];

  while (pendingErrors.length > 0 && errors.length < 3) {
    const currentError = pendingErrors.shift();
    if (
      !currentError ||
      (typeof currentError !== "object" && typeof currentError !== "function") ||
      seenErrors.has(currentError)
    ) {
      continue;
    }

    seenErrors.add(currentError);
    errors.push(currentError);

    if (currentError.cause) {
      pendingErrors.push(currentError.cause);
    }
    if (Array.isArray(currentError.errors)) {
      pendingErrors.push(...currentError.errors.slice(0, 2));
    }
  }

  const errorName = typeof error?.name === "string" ? error.name : "Error";
  const safeErrorNamePattern = /^(?:Error|AggregateError|TypeError|RangeError|ReferenceError|SyntaxError|[A-Z][A-Za-z0-9]*(?:Error|Exception|Failure))$/;
  const nameForLog = safeErrorNamePattern.test(errorName) ? errorName : "Error";
  const rawMessages = errors.map((cause) => {
    const rawCauseName = typeof cause.name === "string" ? cause.name : "Error";
    const name = safeErrorNamePattern.test(rawCauseName) ? rawCauseName : "Error";
    const message = typeof cause.message === "string" ? cause.message : "Unknown shutdown error";
    return `${name}: ${message}`;
  });
  if (rawMessages.length === 0) {
    rawMessages.push(typeof error === "string" ? error : "Unknown shutdown error");
  }
  const combinedMessage = rawMessages.join(" <- ");
  const messageForLog = redactSensitiveText(combinedMessage)
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "[REDACTED_AUTH]")
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, "[REDACTED_URL]")
    .replace(/(\bOTEL_[A-Z0-9_]+\s*=\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/(["']?\b(?:endpoint|headers|credentials?|client[_-]?secret)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .slice(0, 1000);
  const causeErrorCodes = errors
    .map((cause) => cause.code)
    .filter((code) => typeof code === "string" && safeErrorCodes.has(code));
  const errorCode = causeErrorCodes[0];
  const classificationText = `${errorName} ${causeErrorCodes.join(" ")} ${combinedMessage}`;
  const isExporterFlushFailure = /(?:otlp|export(?:er|ing)?|flush)/i.test(classificationText)
    || /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|EPIPE)\b/.test(classificationText);

  return {
    shutdownFailureType: isExporterFlushFailure ? "exporter_flush" : "sdk_shutdown",
    errorName: nameForLog,
    ...(errorCode && safeErrorCodes.has(errorCode) ? { errorCode } : {}),
    errorMessage: messageForLog,
  };
}

function logRequestError(error, req, statusCode) {
  if (error && (typeof error === "object" || typeof error === "function")) {
    if (loggedErrors.has(error)) {
      return;
    }
    loggedErrors.add(error);
  }

  const rawName = typeof error?.name === "string" ? error.name : "Error";
  const rawCode = typeof error?.code === "string" ? error.code : undefined;
  log("error", "Request failed", {
    statusCode,
    errorName: /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(rawName) ? rawName : "Error",
    ...(rawCode && /^[A-Za-z0-9_.-]{1,64}$/.test(rawCode) ? { errorCode: rawCode } : {}),
  }, req);
}

// Structured logger. Pass req for request-specific entries.
function log(level, message, metadata = {}, req = null) {
  const entry = {
    level,
    service: "payment-service",
    message,
    timestamp: new Date().toISOString(),
    ...metadata,
  };

  if (req?.requestId) {
    entry.requestId = req.requestId;
  }

  const activeSpan = trace.getActiveSpan();
  const spanContext = activeSpan?.spanContext();

  if (spanContext && isSpanContextValid(spanContext)) {
    entry.trace_id = spanContext.traceId;
    entry.span_id = spanContext.spanId;
  }

  console.log(JSON.stringify(entry));
}

// Set request IDs before body parsing and routes so all responses include one.
app.use((req, res, next) => {
  const incomingRequestId = req.get("x-request-id");

  req.requestId = incomingRequestId && /^[A-Za-z0-9_-]{1,64}$/.test(incomingRequestId)
    ? incomingRequestId
    : randomUUID();

  res.setHeader("x-request-id", req.requestId);

  const activeSpan = trace.getActiveSpan();

  activeSpan?.setAttribute("app.request_id", req.requestId);

  const startedAt = process.hrtime.bigint();

  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;

    log("info", "Request completed", {
      method: req.method,
      route: getRouteTemplate(req),
      statusCode: res.statusCode,
      durationMs: Number(durationMs.toFixed(2)),
    }, req);
  });

  next();
});

app.use(metricsMiddleware);

const requireFaultAdmin = registerRemediationFaultRoutes(app, express.json({ limit: "1kb", inflate: false }));
const parseJson = express.json({ limit: "2kb", inflate: false });

app.get("/metrics", metricsHandler);

function createHttpError(statusCode, publicMessage, internalMessage = publicMessage) {
  const error = new Error(internalMessage);
  error.statusCode = statusCode;
  error.publicMessage = publicMessage;
  return error;
}

// Health check
app.get("/health", (req, res) => {
  res.status(200).json({
    service: "payment-service",
    status: "healthy",
    timestamp: new Date().toISOString(),
    requestId: req.requestId,
  });
});

// Readiness indicates whether the service should receive production traffic.
app.get("/ready", (req, res) => {
  const status = isReady ? "ready" : "not_ready";

  return res.status(isReady ? 200 : 503).json({
    service: "payment-service",
    status,
    timestamp: new Date().toISOString(),
    requestId: req.requestId,
  });
});

// Development-only endpoint for manually exercising readiness checks.
if (process.env.NODE_ENV !== "production") {
  app.post("/api/dev/readiness", requireFaultAdmin, parseJson, (req, res, next) => {
    const { ready } = req.body || {};

    if (typeof ready !== "boolean") {
      return next(createHttpError(400, "ready must be a boolean"));
    }

    if (isReady !== ready) {
      isReady = ready;
      log("warn", "Readiness state changed", {
        ready: isReady,
        status: isReady ? "ready" : "not_ready",
      }, req);
    }

    return res.status(200).json({
      service: "payment-service",
      status: isReady ? "ready" : "not_ready",
      timestamp: new Date().toISOString(),
      requestId: req.requestId,
    });
  });
}

// View current fault configuration
app.get("/api/faults", requireFaultAdmin, (req, res) => {
  res.status(200).json(faultState);
});

// Enable or disable error injection
app.post("/api/faults/error", requireFaultAdmin, parseJson, (req, res, next) => {
  const { enabled } = req.body || {};

  if (typeof enabled !== "boolean") {
    return next(createHttpError(400, "enabled must be a boolean"));
  }

  faultControls.set("error", enabled);

  log("warn", "Error fault configuration changed", {
    errorEnabled: enabled,
  }, req);

  return res.status(200).json({
    message: "Error fault configuration updated",
    errorEnabled: faultState.errorEnabled,
  });
});

// Enable or disable latency injection
app.post("/api/faults/latency", requireFaultAdmin, parseJson, (req, res, next) => {
  const { enabled, delayMs } = req.body || {};

  if (typeof enabled !== "boolean") {
    return next(createHttpError(400, "enabled must be a boolean"));
  }

  if (
    enabled &&
    (!Number.isInteger(delayMs) || delayMs < 1 || delayMs > 5000)
  ) {
    return next(createHttpError(400, "delayMs must be an integer between 1 and 5000"));
  }

  faultControls.set("latency", enabled, delayMs);

  log("warn", "Latency fault configuration changed", {
    latencyEnabled: enabled,
    delayMs: faultState.delayMs,
  }, req);

  return res.status(200).json({
    message: "Latency fault configuration updated",
    ...faultState,
  });
});

// Inject latency into payment requests
app.use("/api/payments", (req, res, next) => {
  if (!faultState.latencyEnabled) {
    return next();
  }

  const delay = faultState.delayMs;

  log("warn", "Artificial latency injected", {
    delayMs: delay,
  }, req);

  setTimeout(next, delay);
});

// Payment endpoint
app.post("/api/payments", parseJson, (req, res, next) => {
  const { orderId, amount } = req.body || {};

  if (typeof orderId !== "string" || orderId.trim().length === 0 || orderId.length > 128) {
    return next(createHttpError(400, "orderId must be a non-empty string of at most 128 characters"));
  }

  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    return next(createHttpError(400, "amount must be a positive finite number"));
  }

  log("info", "Payment request received", {}, req);

  if (faultState.errorEnabled) {
    return next(createHttpError(
      500,
      "Payment processing failed",
      "Simulated internal payment processing failure",
    ));
  }

  return res.status(200).json({
    message: "Payment successful",
    paymentId: `pay_${Date.now()}`,
    orderId,
    amount,
    status: "SUCCESS",
  });
});

// Manual error endpoint kept for direct testing
app.get("/api/payments/test-error", requireFaultAdmin, (req, res, next) => {
  return next(createHttpError(
    500,
    "Payment processing failed",
    "Manual test error triggered",
  ));
});

// Keep the error handler after all routes and hide internal error details.
app.use((err, req, res, next) => {
  if (res.headersSent) {
    logRequestError(err, req, res.statusCode);
    return next(err);
  }

  const statusCode = Number.isInteger(err.statusCode)
    ? err.statusCode
    : ([400, 413, 415].includes(err.status) ? err.status : 500);
  const publicMessage = err.publicMessage
    || (statusCode < 500 ? "Invalid request body" : "Internal server error");

  logRequestError(err, req, statusCode);

  return res.status(statusCode).json({
    service: "payment-service",
    error: publicMessage,
    requestId: req.requestId,
  });
});

const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, app);

function shutdown(signal) {
  if (shutdownStarted) {
    return;
  }

  shutdownStarted = true;
  isReady = false;

  log("warn", "Graceful shutdown initiated", {
    signal,
    ready: isReady,
  });

  const shutdownTimeout = setTimeout(() => {
    log("warn", "Graceful shutdown timed out; forcing termination", {
      timeoutMs: SHUTDOWN_TIMEOUT_MS,
    });
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  server.close(async (error) => {
    if (error) {
      log("error", "Graceful shutdown failed", {
        error: error.message,
      });
      process.exitCode = 1;
    }

    try {
      await shutdownTracing();

      if (!error) {
        log("info", "Graceful shutdown completed", { signal });
        clearTimeout(shutdownTimeout);
      }
    } catch (tracingError) {
      log("error", "OpenTelemetry shutdown failed", {
        ...getOpenTelemetryShutdownErrorDetails(tracingError),
      });
      process.exitCode = 1;
    }
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.listen(PORT, HOST, () => {
  log("info", `Payment service running on port ${PORT}`);
});
