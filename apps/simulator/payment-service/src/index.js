
import express from "express"
import "dotenv/config"

const app = express();
const PORT = process.env.PORT || 5001;

app.use(express.json());

// Health check
app.get("/health", (req, res) => {
  res.status(200).json({
    service: "payment-service",
    status: "healthy",
    timestamp: new Date().toISOString(),
  });
});

// Simulated payment endpoint
app.post("/api/payments", (req, res) => {
  const { orderId, amount } = req.body;

  console.log(JSON.stringify({
    level: "info",
    service: "payment-service",
    message: "Payment request received",
    orderId,
    amount,
    timestamp: new Date().toISOString(),
  }));

  if (!orderId || !amount) {
    return res.status(400).json({
      message: "orderId and amount are required",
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

// Intentional failure endpoint
app.get("/api/payments/test-error", (req, res) => {
  console.error(JSON.stringify({
    level: "error",
    service: "payment-service",
    message: "Simulated payment failure",
    timestamp: new Date().toISOString(),
  }));

  return res.status(500).json({
    service: "payment-service",
    error: "Internal payment processing error",
    status: "FAILED",
  });
});

app.listen(PORT, () => {
  console.log(`Payment service running on port ${PORT}`);
});
