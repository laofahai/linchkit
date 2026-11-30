import { type Attributes, context, propagation, SpanStatusCode, trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { NodeSDK } from "@opentelemetry/sdk-node";

export function startTelemetry(serviceName: string) {
  const traceEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const baseEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!traceEndpoint && !baseEndpoint) return { shutdown: async () => {} };
  const url =
    traceEndpoint ?? new URL("v1/traces", `${baseEndpoint?.replace(/\/$/, "")}/`).toString();
  const sdk = new NodeSDK({
    resource: resourceFromAttributes({ "service.name": serviceName }),
    traceExporter: new OTLPTraceExporter({ url }),
  });
  sdk.start();
  return { shutdown: () => sdk.shutdown() };
}

export function withRuntimeSpan<T>(
  name: string,
  attributes: Attributes,
  work: () => Promise<T>,
  parent?: Record<string, string>,
): Promise<T> {
  const active = context.active();
  return trace
    .getTracer("linchkit-v2")
    .startActiveSpan(
      name,
      { attributes },
      parent ? propagation.extract(active, parent) : active,
      async (span) => {
        try {
          return await work();
        } catch (error) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw error;
        } finally {
          span.end();
        }
      },
    );
}
