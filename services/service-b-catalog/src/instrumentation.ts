import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationType } from '@opentelemetry/sdk-metrics';
import { HostMetrics } from '@opentelemetry/host-metrics';

// Metrics : pulled by Prometheus on GET /metrics (served by server.ts)
export const prometheusExporter = new PrometheusExporter({ preventServerStart: true });

// Latency buckets in seconds, shared by the squad (same list as service D).
// Peer review of B, dimension 1: with a first bucket of 0-5 ms, histogram_quantile(0.95)
// stayed pinned at 4.75 ms (0.95 x 5 ms) and hid any drift below 5 ms.
// 0.1 is kept for SLO 2 ("< 100 ms").
export const LATENCY_BUCKETS_S = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.3, 0.5, 1, 2.5, 5];

// Traces & Logs : pushed over OTLP/gRPC to the OTel Collector (-> Jaeger / Loki).
// The Collector URL comes from OTEL_EXPORTER_OTLP_ENDPOINT (docker-compose.yml).
const sdk = new NodeSDK({
    serviceName: 'service-b-catalog',
    traceExporter: new OTLPTraceExporter(),
    metricReaders: [prometheusExporter],
    // The automatic metric http.server.request.duration (used by the squad dashboard)
    // gets the same fine buckets as our own histogram.
    views: [
        {
            instrumentName: 'http.server.request.duration',
            aggregation: {
                type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
                options: { boundaries: LATENCY_BUCKETS_S },
            },
        },
    ],
    logRecordProcessors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() })],
    instrumentations: [
        getNodeAutoInstrumentations({
            // Do not trace Prometheus scraping (/metrics, every 5 s) nor Docker
            // healthchecks (/healthz, every 10 s): Jaeger stays readable.
            // They are still counted in the RED metrics.
            '@opentelemetry/instrumentation-http': {
                ignoreIncomingRequestHook: (req) => {
                    const path = (req.url ?? '').split('?')[0];
                    return path === '/metrics' || path === '/healthz';
                },
            },
            // Peer review of B, dimension 2: 5 Express middleware spans per request
            // (query, expressInit, metrics, cors, jsonParser) drowned the business span.
            // Only the request handler and our catalog_store.* spans are kept.
            '@opentelemetry/instrumentation-express': {
                ignoreLayersType: ['middleware' as never],
            },
        }),
    ],
});

sdk.start();

// USE: process CPU and memory (process_cpu_utilization, process_memory_usage)
// for the "USE" row of the dashboard, like services A and C.
new HostMetrics({ name: 'service-b-catalog' }).start();
