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

const sdk = new NodeSDK({
  serviceName: "payment-service",
  traceExporter: new OTLPTraceExporter({ url: tracesEndpoint }),
  instrumentations: [
    getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-http": {
        ignoreIncomingRequestHook: (request) => {
          return request.url?.startsWith("/metrics") ?? false;
        },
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
