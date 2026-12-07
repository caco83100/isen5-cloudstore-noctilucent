import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { ChargeRequest, ChargeResponse, ErrorResponse } from './types';
import { randomUUID } from 'crypto';
import { trace, SpanStatusCode, metrics } from '@opentelemetry/api'; // I could have combined this with the metrics import, but prefer keeping them separate.
import { logs, SeverityNumber } from '@opentelemetry/api-logs';

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8084;
const SERVICE_NAME = 'service-d-payment';

const idempotencyStore = new Map<string, ChargeResponse>();

const tracer = trace.getTracer(SERVICE_NAME); // Use this to create custom spans.

// ==============================
// Simulation settings:
// ==============================
// Set to 0 to disable the simulated delay; use a larger value in milliseconds to model provider latency.
const PAYMENT_LATENCY_MS = 3000;
// Set to 0 to disable simulated declines; values from 0 to 1 set the decline probability (e.g. 0.3 = 30%).
const PAYMENT_DECLINE_RATE = 0;

// ===================================
// Start of the logging function.
// ===================================
type LogLevel = 'info' | 'warn' | 'error';

// OpenTelemetry logger: logs emitted here go to the Collector and then to Loki.
const otelLogger = logs.getLogger(SERVICE_NAME);
const SEVERITY: Record<LogLevel, SeverityNumber> = {
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

function log(
  level: LogLevel,
  message: string,
  attributes: Record<string, string | number | boolean> = {},
): void {
  const spanContext = trace.getActiveSpan()?.spanContext();

  const logEntry = {
    timestamp: new Date().toISOString(),
    level,
    service: SERVICE_NAME,
    message,
    ...attributes,
    trace_id: spanContext?.traceId ?? null,
    span_id: spanContext?.spanId ?? null,
  };

  console.log(JSON.stringify(logEntry));

  // Send the same log to Loki. The SDK automatically attaches the trace_id / span_id
  // of the active span, enabling the "View trace in Jaeger" link in Grafana.
  otelLogger.emit({
    severityNumber: SEVERITY[level],
    severityText: level.toUpperCase(),
    body: message,
    attributes, // order_id, payment_status, etc. become searchable fields in Loki.
  });
}
// =================================
// End of the logging function.
// =================================


app.use(cors());
// express.json() is registered after the metrics middleware (below), so that
// requests with invalid JSON (400) are counted in the RED metrics too.

/* Moved the healthz endpoint below. */


// ==========================================
// My workspace for /metrics.
// Stay out of my space! >:[
// ==========================================
import { prometheusExporter } from './instrumentation';


// Get the meter used to register instruments such as counters.
const meter = metrics.getMeter(SERVICE_NAME);

// Create the request counter.
const httpRequests = meter.createCounter('http_requests', {
  description: 'Total des requêtes HTTP terminées',
  unit: '{request}',  // The counter records requests. The unit is optional but useful for documentation (the library appears to recognize 'request').
});

// Initialize the histogram.
const httpRequestDuration = meter.createHistogram(
  'http_request_duration',
  {
    description: 'Durée des requêtes HTTP',
    unit: 's',
    advice: { explicitBucketBoundaries: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.3, 0.5, 1, 2.5, 5] },
  },
);

const httpErrors = meter.createCounter('http_errors', {
  description: 'Nombre total de requêtes HTTP en erreur',
  unit: '{error}',
});

// Initialize error series to 0 at startup.
// A Prometheus counter is created on its first increment: a series first seen at 2
// yields increase() = 0. As a result, the FIRST errors of a status code after a (re)start
// were excluded from SLO D1 (5xx), the error budget, and "Errors".
// Labels must match those in the middleware below (status_code as a string).
const KNOWN_ERRORS: Array<[method: string, route: string, status_codes: number[]]> = [
  ['POST', '/payments/charge', [400, 402, 500]], // validation, payment declined, internal error
  ['POST', 'unmatched', [400, 404, 413]], // malformed JSON, unknown route, request body too large
  ['GET', 'unmatched', [404]],
];
for (const [method, route, statusCodes] of KNOWN_ERRORS) {
  for (const status of statusCodes) {
    const attributes = { method, route, status_code: String(status) };
    httpRequests.add(0, attributes);
    httpErrors.add(0, attributes);
  }
}

// This middleware defines how each request is handled.
app.use((req: Request, res: Response, next) => {
  // Do not include /metrics scrapes in business metrics.
  if (req.path === '/metrics') {
    return next();
  }

  const start = process.hrtime.bigint();

  res.on('finish', () => {
    const durationSeconds =
      Number(process.hrtime.bigint() - start) / 1e9;

    // By the time the request finishes, Express has normally resolved the route
    // and set the HTTP status.
    // req.route is undefined for an unknown route or invalid JSON
    // (express.json fails before routing): never read req.route.path here,
    // as an exception in this 'finish' listener would crash the process.
    const route = req.route?.path ?? 'unmatched';

    const attributes = {
      method: req.method,
      route,
      status_code: String(res.statusCode),
    };

    httpRequests.add(1, attributes);  // Total number of requests.

    if (res.statusCode >= 400) {
      httpErrors.add(1, attributes);
    }

    httpRequestDuration.record(
      durationSeconds,
      attributes,
    );
  });

  next();
});

app.use(express.json());

/**
 * GET /metrics
 * Purpose: Prometheus exposition format endpoint.
 * Skeleton: Returns 501 Not Implemented.
 * TODO [Lab 2]: Install OpenTelemetry and implement RED metrics collection (http_requests_total, http_request_duration_seconds). We will use OpenTelemetry for this.
 */
app.get('/metrics', (req: Request, res: Response) => {
  prometheusExporter.getMetricsRequestHandler(req, res);
});


// Operational health probe
app.get('/healthz', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: SERVICE_NAME,
    timestamp: new Date().toISOString(),
  });
});

// ==========================================
// Service Endpoints (Skeleton - Unimplemented)
// ==========================================

/**
 * POST /payments/charge
 * Purpose: Simulates payment authorization with idempotency keys.
 * Skeleton: Returns 501 Not Implemented.
 */

app.post(
  '/payments/charge',
  async (
    req: Request<{}, {}, ChargeRequest>,
    res: Response<ChargeResponse | ErrorResponse>
  ) => {
    return tracer.startActiveSpan('payment.process', async (span) => {
      // Centralize rejected requests.
      const rejectValidation = (reason: string) => {
        // Mark payment processing as failed.
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: reason,
        });

        // Add searchable information to Jaeger.
        span.setAttribute('error.type', 'validation_error');
        span.setAttribute('validation.reason', reason);
        span.setAttribute('http.response.status_code', 400);

        // Also send a log to Loki.
        log('warn', 'Payment request rejected', {
          reason,
          status_code: 400,
        });

        return res.status(400).json({
          error: 'Bad Request',
          message: reason,
          status_code: 400,
        });
      };
      try {
        // Check that the request body has the expected structure.
        const body: unknown = req.body;

        if (
          body === null ||
          typeof body !== 'object' ||
          Array.isArray(body)
        ) {
          // rejectValidation writes the WARN log; do not write a duplicate here.
          return rejectValidation('Request body must be a JSON object');
          //return res.status(400).json({
          //  error: 'Bad Request',
          //  message: 'Request body must be a JSON object.',
          //  status_code: 400,
          //});
        }

        const { order_id, amount_cents, idempotency_key } = body as Partial<ChargeRequest>;


        const missingFields: string[] = [];
        const validationErrors: string[] = [];

        // Validate the idempotency key.
        if (
          typeof idempotency_key !== 'string' ||
          idempotency_key.trim().length === 0
        ) {
          missingFields.push('idempotency_key');
        }

        // Validate the order ID.
        if (
          typeof order_id !== 'string' ||
          order_id.trim().length === 0
        ) {
          missingFields.push('order_id');
        }

        // Validate the amount.
        if (
          typeof amount_cents !== 'number' ||
          !Number.isSafeInteger(amount_cents) ||
          amount_cents <= 0
        ) {
          validationErrors.push(
            'amount_cents must be a positive safe integer'
          );
        }

        if (missingFields.length > 0 || validationErrors.length > 0) {
          const reason = [
            ...(missingFields.length > 0
              ? [`Missing fields: ${missingFields.join(', ')}`]
              : []),
            ...validationErrors,
          ].join('; ');

          span.setAttribute(
            'validation.missing_fields',
            missingFields.join(',')
          );

          return rejectValidation(reason);
        }

        if (
          typeof order_id !== 'string' ||
          typeof idempotency_key !== 'string' ||
          typeof amount_cents !== 'number'
        ) {
          throw new Error('Unexpected invalid payment data');
        }
        // Add business attributes to the span.
        span.setAttribute('payment.order_id', order_id);
        span.setAttribute('payment.amount_cents', amount_cents);

        // Check for an existing idempotent request.
        const existingPayment = await tracer.startActiveSpan(
          'idempotency_store.lookup',
          async (span) => {
            try {
              return idempotencyStore.get(idempotency_key);
            } catch (error) {
              span.recordException(
                error instanceof Error ? error : new Error(String(error))
              );
              span.setStatus({ code: SpanStatusCode.ERROR });
              throw error;
            } finally {
              span.end();
            }
          }
        );

        if (existingPayment) {
          // #LOG_JSON
          log('info', 'Payment found in idempotency store', {
            order_id,
            payment_status: existingPayment.status,
          });

          span.setAttribute('payment.idempotency_hit', true);

          return res.status(
            existingPayment.status === 'SUCCESS' ? 200 : 402,
          ).json(existingPayment);
        }

        span.setAttribute('payment.idempotency_hit', false);

        if (PAYMENT_LATENCY_MS > 0) {
          // Simulate provider latency.
          await new Promise<void>((resolve) => {
            setTimeout(resolve, PAYMENT_LATENCY_MS);
          });
        }

        // Simulate a decline or approval.
        let paymentResponse: ChargeResponse;
        let httpStatus: number;

        if (Math.random() < PAYMENT_DECLINE_RATE) {
          paymentResponse = {
            transaction_id: randomUUID(),
            status: 'FAILED_DECLINED',
            code: 402,
            message: 'Payment declined by the simulated provider.',
          };

          httpStatus = 402;
        } else {
          paymentResponse = {
            transaction_id: randomUUID(),
            status: 'SUCCESS',
            code: 200,
            message: 'Payment successful',
          };

          httpStatus = 200;
        }

        // Store the response.
        await tracer.startActiveSpan(
          'idempotency_store.write',
          async (span) => {
            try {
              idempotencyStore.set(idempotency_key, paymentResponse);
            } catch (error) {
              span.recordException(
                error instanceof Error ? error : new Error(String(error))
              );
              span.setStatus({ code: SpanStatusCode.ERROR });
              throw error;
            } finally {
              span.end();
            }
          }
        );
        // #LOG_JSON
        log(
          paymentResponse.status === 'SUCCESS' ? 'info' : 'warn',
          'Payment processing completed',
          {
            order_id,
            transaction_id: paymentResponse.transaction_id,
            payment_status: paymentResponse.status,
            amount_cents,
            status_code: httpStatus,
          },
        );

        span.setAttribute('payment.status', paymentResponse.status);
        span.setAttribute('http.response.status_code', httpStatus);

        return res.status(httpStatus).json(paymentResponse);

      } catch (error) {
        // #LOG_JSON
        log('error', 'Payment processing failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        // Record the error in the trace.
        span.recordException(
          error instanceof Error ? error : new Error(String(error))
        );

        span.setStatus({
          code: SpanStatusCode.ERROR,
        });

        log('error', 'Internal Server Error', { reason: 'An unexpected error occurred while processing payment.', status_code: 500, });
        return res.status(500).json({
          error: 'Internal Server Error',
          message: 'An unexpected error occurred while processing payment.',
          status_code: 500,
        });

      } finally {
        // Always end the span, including on early returns.
        span.end();
      }
    });
  }
);

// Error handler (must be registered AFTER the routes).
// express.json() throws on a malformed body: return a JSON 400 instead of Express's
// default HTML page. Any other error -> JSON 500.
app.use((err: { type?: string; status?: number; message?: string }, _req: Request, res: Response, _next: NextFunction) => {
  const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
  const message = err.type === 'entity.parse.failed' ? 'Malformed JSON body' : status < 500 ? err.message ?? 'Bad Request' : 'Unexpected error';
  if (status >= 500) {
    trace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
  }
  log(status >= 500 ? 'error' : 'warn', 'Request rejected by error handler', { reason: message, status_code: status });
  res.status(status).json({ error: status < 500 ? 'Bad Request' : 'Internal Server Error', message, status_code: status });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[${SERVICE_NAME}] listening on port ${PORT}`);
});
