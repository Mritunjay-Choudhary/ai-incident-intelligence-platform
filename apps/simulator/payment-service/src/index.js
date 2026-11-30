
import express from "express"
import "dotenv/config"
import { faultState } from "./faults.js";

const app = express();
const PORT = process.env.PORT || 5001;

app.use(express.json());

// Structured logger
function log(level, message, metadata = {}) {
  console.log(JSON.stringify({
    level,
    service: "payment-service",
    message,
    timestamp: new Date().toISOString(),
    ...metadata,
  }));
}

// Health check
app.get("/health", (req, res) => {
  res.status(200).json({
    service: "payment-service",
    status: "healthy",
    timestamp: new Date().toISOString(),
  });
});

// View current fault configuration
app.get("/api/faults", (req, res) => {
  res.status(200).json(faultState);
});

// Enable or disable error injection
app.post("/api/faults/error", (req, res) => {
  const { enabled } = req.body;

  if (typeof enabled !== "boolean") {
    return res.status(400).json({
      message: "enabled must be a boolean",
    });
  }

  faultState.errorEnabled = enabled;

  log("warn", "Error fault configuration changed", {
    errorEnabled: enabled,
  });

  return res.status(200).json({
    message: "Error fault configuration updated",
    errorEnabled: faultState.errorEnabled,
  });
});

// Enable or disable latency injection
app.post("/api/faults/latency", (req, res) => {
  const { enabled, delayMs } = req.body;

  if (typeof enabled !== "boolean") {
    return res.status(400).json({
      message: "enabled must be a boolean",
    });
  }

  if (
    enabled &&
    (!Number.isInteger(delayMs) || delayMs < 1 || delayMs > 5000)
  ) {
    return res.status(400).json({
      message: "delayMs must be an integer between 1 and 5000",
    });
  }

  faultState.latencyEnabled = enabled;
  faultState.delayMs = enabled ? delayMs : 0;

  log("warn", "Latency fault configuration changed", {
    latencyEnabled: enabled,
    delayMs: faultState.delayMs,
  });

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
  });

  setTimeout(next, delay);
});

// Payment endpoint
app.post("/api/payments", (req, res) => {
  const { orderId, amount } = req.body;

  log("info", "Payment request received", {
    orderId,
    amount,
  });

  if (!orderId || !amount) {
    return res.status(400).json({
      message: "orderId and amount are required",
    });
  }

  if (faultState.errorEnabled) {
    log("error", "Injected payment failure", {
      orderId,
    });

    return res.status(500).json({
      service: "payment-service",
      error: "Simulated internal payment processing failure",
      status: "FAILED",
    });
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
app.get("/api/payments/test-error", (req, res) => {
  log("error", "Manual test error triggered");

  return res.status(500).json({
    service: "payment-service",
    error: "Internal payment processing error",
    status: "FAILED",
  });
});

app.listen(PORT, () => {
  log("info", `Payment service running on port ${PORT}`);
});
