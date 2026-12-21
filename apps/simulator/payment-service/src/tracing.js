import "dotenv/config";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { NodeSDK } from "@opentelemetry/sdk-node";

const tracesEndpoint =
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
  `${(
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT ||
    "http://jaeger:4318"
  ).replace(/\/$/, "")}/v1/traces`;

const tracedPaths = new Set([
  "/health", "/ready", "/api/payments", "/api/payments/test-error",
  "/api/dev/readiness", "/api/faults", "/api/faults/error", "/api/faults/latency",
  "/api/remediation/faults/error", "/api/remediation/faults/latency",
]);

const sdk = new NodeSDK({
  serviceName: "payment-service",
  traceExporter: new OTLPTraceExporter({ url: tracesEndpoint }),
  instrumentations: [
    getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-http": {
        // The HTTP instrumentation captures the raw URL. Only trace canonical
        // routes without caller-supplied path segments or query parameters.
        ignoreIncomingRequestHook: (request) => !tracedPaths.has(request.url),
      },
    }),
  ],
});

sdk.start();

let shutdownPromise;

export function shutdownTracing() {
  if (!shutdownPromise) {
    shutdownPromise = sdk.shutdown();
  }

  return shutdownPromise;
}
