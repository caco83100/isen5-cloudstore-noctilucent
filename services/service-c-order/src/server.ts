import express, { Request, Response, NextFunction, RequestHandler } from 'express';
import cors from 'cors';
import { randomUUID } from 'crypto';
import { CheckoutRequest, CheckoutResponse, ErrorResponse, OrderItem } from './types';
import pino from 'pino';
import { context, trace, metrics, Span, SpanContext, SpanStatusCode, Attributes } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { suppressTracing } from '@opentelemetry/core';
import { prometheusExporter, shutdownTelemetry, INCOMING_CONTEXT_KEY, TECHNICAL_ROUTES } from './instrumentation';

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8083;
const SERVICE_NAME = 'service-c-order';
const STARTED_AT = Date.now();

// Downstream service configuration
const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://service-a:8081';
const CATALOG_SERVICE_URL = process.env.CATALOG_SERVICE_URL || 'http://service-b:8082';
const PAYMENT_SERVICE_URL = process.env.PAYMENT_SERVICE_URL || 'http://service-d:8084';

// Fail fast: calls to A, B, or D cannot exceed this timeout (previously 4-5 s of DNS wait).
const DOWNSTREAM_TIMEOUT_MS = Number(process.env.DOWNSTREAM_TIMEOUT_MS ?? 2000);
const PROBE_TIMEOUT_MS = 1000;

// C's input contract (aligned with B: quantity must be a positive integer).
const ALLOWED_PAYMENT_METHODS = ['card', 'paypal', 'bank_transfer'];
const MAX_ITEMS = 50;
const MAX_QUANTITY = 1000;

type Downstream = 'service-a' | 'service-b' | 'service-d';
const DEPENDENCIES: Record<Downstream, string> = {
  'service-a': AUTH_SERVICE_URL,
  'service-b': CATALOG_SERVICE_URL,
  'service-d': PAYMENT_SERVICE_URL,
};

// ==========================================
// Structured JSON logs (pino) with trace_id / span_id
// ==========================================
// Logs -> Loki: emitted here through the OTel Logs API (pino log sending is
// disabled in instrumentation.ts) so severity_text is uppercase (INFO / WARN /
// ERROR / FATAL) like in services A, B and D. trace_id / span_id are attached by the SDK.
const otelLogger = logs.getLogger(SERVICE_NAME);
const PINO_LEVELS: Record<number, [SeverityNumber, string]> = {
  10: [SeverityNumber.TRACE, 'TRACE'],
  20: [SeverityNumber.DEBUG, 'DEBUG'],
  30: [SeverityNumber.INFO, 'INFO'],
  40: [SeverityNumber.WARN, 'WARN'],
  50: [SeverityNumber.ERROR, 'ERROR'],
  60: [SeverityNumber.FATAL, 'FATAL'],
};

function emitToOtel(level: number, args: unknown[]) {
  const [first, second] = args;
  const fields = typeof first === 'object' && first !== null ? (first as Record<string, unknown>) : {};
  const message = typeof first === 'string' ? first : typeof second === 'string' ? second : '';
  const attributes: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') attributes[key] = value;
    else if (value !== undefined && value !== null) attributes[key] = JSON.stringify(value);
  }
  const [severityNumber, severityText] = PINO_LEVELS[level] ?? [SeverityNumber.INFO, 'INFO'];
  otelLogger.emit({ severityNumber, severityText, body: message, attributes });
}

const logger = pino({
  base: { service: SERVICE_NAME },
  timestamp: pino.stdTimeFunctions.isoTime,
  hooks: {
    // Every logger.info/warn/error call: console (pino) + Loki (OTel)
    logMethod(args, method, level) {
      emitToOtel(level, args);
      return method.apply(this, args);
    },
  },
  mixin() {
    const span = trace.getActiveSpan();
    if (!span) return {};
    const { traceId, spanId } = span.spanContext();
    return { trace_id: traceId, span_id: spanId };
  },
});

// Error serializes as {}: extract the useful fields (previously Loki showed err={}).
function errorFields(err: unknown): Record<string, string> {
  if (err instanceof DownstreamError) {
    return { downstream: err.downstream, error_type: err.code, error_message: err.message };
  }
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
    return {
      error_type: cause?.code ?? err.name,
      error_message: cause?.message ?? err.message,
      error_stack: (err.stack ?? '').split('\n').slice(0, 4).join(' | '),
    };
  }
  return { error_type: 'unknown', error_message: String(err) };
}

// ==========================================
// Crash = FATAL log in Loki + flush OTel exports before exit.
// ==========================================
// Previously, the TypeError that killed C appeared only in `docker compose logs`, and the
// failed request's span batch was lost with the process.
// restart: unless-stopped (docker-compose.yml) restarts the container afterward.
let crashing = false;
function crash(kind: 'uncaughtException' | 'unhandledRejection', err: unknown) {
  if (crashing) return;
  crashing = true;
  logger.fatal({ crash_kind: kind, ...errorFields(err) }, 'process crashed');
  shutdownTelemetry().finally(() => process.exit(1));
}
process.on('uncaughtException', (err) => crash('uncaughtException', err));
process.on('unhandledRejection', (reason) => crash('unhandledRejection', reason));

// ==========================================
// Metrics (OpenTelemetry)
// ==========================================
// USE (CPU, memory, event loop) metrics are provided by instrumentation.ts
// (HostMetrics + RuntimeNodeInstrumentation).

const meter = metrics.getMeter(SERVICE_NAME, '1.1.0');

// Spans internes (cascade Jaeger)
const tracer = trace.getTracer(SERVICE_NAME, '1.1.0');

// R and E: counts every request, split by method, route and status code
// (the Prometheus exporter appends "_total" -> http_requests_total)
const httpRequestsTotal = meter.createCounter('http_requests', {
  description: 'Total number of HTTP requests',
});

// D: measures how long each request takes, in seconds
const httpRequestDuration = meter.createHistogram('http_request_duration_seconds', {
  description: 'HTTP request duration in seconds',
  advice: { explicitBucketBoundaries: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.3, 0.5, 1, 2.5, 5] },
});

// Saga compensations (inventory returned to B): released | failed
const sagaCompensations = meter.createCounter('saga_compensations', {
  description: 'Saga compensations (inventory release) by result',
});
// Create series at 0 on startup; otherwise Prometheus misses the first compensation (increase = 0).
sagaCompensations.add(0, { result: 'released' });
sagaCompensations.add(0, { result: 'failed' });

// The same applies to checkout error codes: a series first created at 2 yields increase() = 0,
// so the FIRST errors of each code after a (re)start were excluded from SLO C1,
// the error budget, and "Errors" (verified: 2 x 504 while C1 remained at 100%).
// Labels must match those in the middleware below (status_code as a string).
// 4xx: business rejections (400 validation, 401 token, 402 payment declined, 404 product, 409 inventory)
// 5xx: failures (500 unexpected, 502 dependency error, 504 dependency timeout)
for (const status of [400, 401, 402, 404, 409, 500, 502, 504]) {
  httpRequestsTotal.add(0, { method: 'POST', route: '/orders/checkout', status_code: String(status) });
}

// Start time: a restart changes this value -> changes(process_start_time_seconds[1h]).
meter
  .createObservableGauge('process_start_time_seconds', { description: 'Start time of the process since unix epoch in seconds' })
  .addCallback((result) => result.observe(STARTED_AT / 1000));

// Dependency health (C probes /healthz on A, B, and D every 10 s): 1 = reachable, 0 = not reachable.
const dependencyUp: Partial<Record<Downstream, number>> = {};
meter
  .createObservableGauge('checkout_dependency_up', { description: 'Dependency reachable from service C (1 = up, 0 = down)' })
  .addCallback((result) => {
    for (const [dependency, value] of Object.entries(dependencyUp)) {
      if (value !== undefined) result.observe(value, { dependency });
    }
  });

// Measure every request for RED metrics (excluding technical routes).
app.use((req: Request, res: Response, next: NextFunction) => {
  if (TECHNICAL_ROUTES.includes(req.path)) return next();
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const labels = {
      method: req.method,
      route: req.route ? req.route.path : 'unmatched',
      status_code: String(res.statusCode),
    };
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    httpRequestsTotal.add(1, labels);
    httpRequestDuration.record(seconds, labels);
  });
  next();
});

app.use(cors());
app.use(express.json());

// ==========================================
// Calls to A, B, and D: timeout and explicit errors.
// ==========================================
class DownstreamError extends Error {
  constructor(
    public readonly downstream: Downstream,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DownstreamError';
  }
}

interface DownstreamResponse {
  status: number;
  ok: boolean;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

async function callDownstream(downstream: Downstream, path: string, init: RequestInit): Promise<DownstreamResponse> {
  try {
    const resp = await fetch(`${DEPENDENCIES[downstream]}${path}`, {
      ...init,
      signal: AbortSignal.timeout(DOWNSTREAM_TIMEOUT_MS),
    });
    const body = await resp.json().catch(() => null);
    return { status: resp.status, ok: resp.ok, body };
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    const code = e.name === 'TimeoutError' ? 'TIMEOUT' : e.cause?.code ?? e.name ?? 'UNKNOWN';
    const message =
      code === 'TIMEOUT' ? `${downstream} did not answer within ${DOWNSTREAM_TIMEOUT_MS} ms` : `${downstream} is unreachable (${code})`;
    throw new DownstreamError(downstream, code, message);
  }
}

// Dependency probe: excluded from traces (otherwise one trace every 10 s per dependency).
async function probeDependencies(): Promise<Record<Downstream, boolean>> {
  const entries = await context.with(suppressTracing(context.active()), () =>
    Promise.all(
      (Object.entries(DEPENDENCIES) as [Downstream, string][]).map(async ([name, baseUrl]) => {
        try {
          const resp = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
          return [name, resp.ok] as const;
        } catch {
          return [name, false] as const;
        }
      }),
    ),
  );
  const result = {} as Record<Downstream, boolean>;
  for (const [name, up] of entries) {
    const previous = dependencyUp[name];
    dependencyUp[name] = up ? 1 : 0;
    result[name] = up;
    // Log only when the state changes (avoid noise every 10 s).
    if (previous === 1 && !up) logger.error({ dependency: name }, 'dependency down');
    if (previous === 0 && up) logger.info({ dependency: name }, 'dependency recovered');
  }
  return result;
}
void probeDependencies();
setInterval(() => void probeDependencies(), 10_000).unref();

// An async route exception goes to the error handler (500) instead of killing the process.
const asyncRoute =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

// Business span wrapping one saga step.
function sagaStep<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
      throw err;
    } finally {
      span.end();
    }
  });
}

// ==========================================
// Sondes
// ==========================================

// Liveness: the process responds (used by Prometheus "up" and for diagnostics).
app.get('/healthz', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: SERVICE_NAME,
    uptime_s: Math.round((Date.now() - STARTED_AT) / 1000),
    timestamp: new Date().toISOString(),
  });
});

// Readiness: can C handle a checkout? (A, B, and D are reachable)
// Previously, /healthz returned "ok" even when 100% of checkouts failed (D was down).
app.get(
  '/readyz',
  asyncRoute(async (_req: Request, res: Response) => {
    const dependencies = await probeDependencies();
    const ready = Object.values(dependencies).every(Boolean);
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      service: SERVICE_NAME,
      dependencies: Object.fromEntries(Object.entries(dependencies).map(([name, up]) => [name, up ? 'up' : 'down'])),
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /metrics
 * Purpose: Prometheus exposition format endpoint (USE + RED metrics via OpenTelemetry).
 */
app.get('/metrics', (req: Request, res: Response) => {
  prometheusExporter.getMetricsRequestHandler(req, res);
});

// ==========================================
// Validate the order body.
// ==========================================
// Previously, {"items":[null]} read item.product_id from null -> TypeError -> C crashed.
function validateCheckout(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return 'Body must be a JSON object { user_id?, items, payment_method }';
  }
  const { user_id, items, payment_method } = body as Partial<Record<keyof CheckoutRequest, unknown>>;
  if (user_id !== undefined && (typeof user_id !== 'string' || user_id.trim() === '')) {
    return 'user_id, when provided, must be a non-empty string';
  }
  if (!Array.isArray(items) || items.length === 0) {
    return 'items must be a non-empty array';
  }
  if (items.length > MAX_ITEMS) {
    return `items must contain at most ${MAX_ITEMS} lines`;
  }
  for (const [index, item] of items.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return `items[${index}] must be an object { product_id, quantity }`;
    }
    const { product_id, quantity } = item as Partial<Record<keyof OrderItem, unknown>>;
    if (typeof product_id !== 'string' || product_id.trim() === '') {
      return `items[${index}].product_id must be a non-empty string`;
    }
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      return `items[${index}].quantity must be an integer between 1 and ${MAX_QUANTITY}`;
    }
  }
  if (typeof payment_method !== 'string' || !ALLOWED_PAYMENT_METHODS.includes(payment_method.trim())) {
    return `payment_method must be one of: ${ALLOWED_PAYMENT_METHODS.join(', ')}`;
  }
  return null;
}

// ==========================================
// Service Endpoints
// ==========================================

/**
 * POST /orders/checkout
 * Purpose: Coordinates distributed checkout transaction saga.
 * Workflow (each step has a saga.* span in Jaeger):
 *   1. saga.verify_auth    : verify the token with A (GET /auth/verify) -> user_id comes from the token
 *   2. saga.reserve_stock  : reserve inventory with B (POST /inventory/reserve)
 *   3. saga.fetch_prices   : fetch prices from B (GET /products) + checkout.compute_total
 *   4. saga.charge_payment : charge through D (POST /payments/charge)
 *   5. saga.confirm_stock  : settle the reservation with B (POST /inventory/confirm) after payment succeeds
 *   -  saga.compensate     : return inventory to B (POST /inventory/release) if a failure occurs after step 2
 *   6. 201 Created { order_id, status: "CONFIRMED" }
 */
app.post(
  '/orders/checkout',
  asyncRoute(async (req: Request, res: Response<CheckoutResponse | ErrorResponse>) => {
    // Unique even for two orders received in the same millisecond.
    // Also used as D's idempotency key.
    const order_id = `ORD-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const body = req.body as Partial<CheckoutRequest> | undefined;
    const claimed_user_id = typeof body?.user_id === 'string' ? body.user_id : undefined;
    let user_id: string | undefined; // Set only after A verifies the token.

    // Fields shared by all logs for this order.
    const ctx = () => ({ order_id, user_id, claimed_user_id });

    // C is the entry point: the client context becomes a span link (see instrumentation.ts).
    const incoming = context.active().getValue(INCOMING_CONTEXT_KEY) as SpanContext | undefined;

    return tracer.startActiveSpan(
      'saga.checkout',
      {
        attributes: { 'app.order.id': order_id },
        links: incoming ? [{ context: incoming, attributes: { 'link.reason': 'client traceparent (not used as parent)' } }] : [],
      },
      async (sagaSpan) => {
        // Return and log an error: 5xx = ERROR (failure), 4xx = WARN (business rejection).
        const fail = (status_code: number, message: string, extra: Record<string, unknown> = {}) => {
          if (res.headersSent) return res;
          const fields = { ...ctx(), status_code, reason: message, ...extra };
          if (status_code >= 500) {
            sagaSpan.setStatus({ code: SpanStatusCode.ERROR, message });
            logger.error(fields, 'checkout failed');
          } else {
            logger.warn(fields, 'checkout failed');
          }
          sagaSpan.setAttribute('app.checkout.outcome', `failed_${status_code}`);
          return res.status(status_code).json({ error: 'Checkout Failed', message, status_code });
        };

        try {
          // 1. Validate the body.
          const invalid = validateCheckout(body);
          if (invalid) return fail(400, invalid);
          const { items, payment_method } = body as CheckoutRequest;

          // 2. The client must provide a token (obtained from POST /auth/login on A).
          const authorization = req.header('authorization');
          if (!authorization) return fail(401, 'Missing authorization token: log in on service A (POST /auth/login)');

          logger.info({ ...ctx(), items_count: items.length, payment_method }, 'checkout started');

          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          let reservation_id: string | undefined;
          let charged = false;

          // Compensation: return reserved inventory for any failure (including network errors/timeouts).
          const compensate = (cause: string) =>
            sagaStep(
              'saga.compensate',
              { 'peer.service': 'service-b', 'app.reservation.id': reservation_id ?? '', 'app.compensation.cause': cause },
              async (span) => {
                try {
                  const release = await callDownstream('service-b', '/inventory/release', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ reservation_id }),
                  });
                  if (!release.ok) {
                    sagaCompensations.add(1, { result: 'failed' });
                    span.setStatus({ code: SpanStatusCode.ERROR, message: `release answered ${release.status}` });
                    logger.error(
                      { ...ctx(), reservation_id, downstream: 'service-b', downstream_status: release.status, reason: release.body?.message },
                      'inventory release failed',
                    );
                    return;
                  }
                  sagaCompensations.add(1, { result: 'released' });
                  logger.info({ ...ctx(), reservation_id, cause }, 'inventory released (compensation)');
                } catch (err) {
                  sagaCompensations.add(1, { result: 'failed' });
                  span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
                  logger.error({ ...ctx(), reservation_id, ...errorFields(err) }, 'inventory release failed');
                }
              },
            );

          try {
            // Step 1: A verifies the token.
            const auth = await sagaStep('saga.verify_auth', { 'peer.service': 'service-a' }, () =>
              callDownstream('service-a', '/auth/verify', { method: 'GET', headers: { ...headers, Authorization: authorization } }),
            );
            if (auth.status >= 500) {
              return fail(502, 'Authentication service error', { downstream: 'service-a', downstream_status: auth.status });
            }
            if (!auth.ok || !auth.body?.valid || typeof auth.body?.user_id !== 'string') {
              // Pass A's reason through (e.g. "Invalid or expired token") so the client knows to sign in again.
              const reason = auth.body?.message ? `Authentication failed: ${auth.body.message}` : 'Authentication failed';
              return fail(401, reason);
            }
            // Place the order for the token owner, never for the user_id in the request body.
            user_id = auth.body.user_id as string;
            sagaSpan.setAttribute('app.user.id', user_id);
            if (claimed_user_id && claimed_user_id !== user_id) {
              sagaSpan.addEvent('user_id.overridden', { claimed_user_id, token_user_id: user_id });
            }

            // Step 2: B reserves inventory.
            const reserve = await sagaStep('saga.reserve_stock', { 'peer.service': 'service-b' }, () =>
              callDownstream('service-b', '/inventory/reserve', { method: 'POST', headers, body: JSON.stringify({ items }) }),
            );
            if (!reserve.ok || !reserve.body?.reservation_id) {
              if (reserve.status === 404 || reserve.status === 409) {
                return fail(reserve.status, reserve.body?.message ?? 'Inventory reservation failed');
              }
              if (reserve.status === 400) {
                return fail(400, 'Order items rejected by the catalog', { downstream: 'service-b', downstream_reason: reserve.body?.message });
              }
              return fail(502, 'Catalog service error', { downstream: 'service-b', downstream_status: reserve.status });
            }
            reservation_id = reserve.body.reservation_id as string;
            sagaSpan.setAttribute('app.reservation.id', reservation_id);

            // Step 3: fetch prices from B and calculate the total.
            const prices = await sagaStep('saga.fetch_prices', { 'peer.service': 'service-b' }, () =>
              callDownstream('service-b', '/products', { method: 'GET', headers }),
            );
            const products: { id: string; price_cents: number }[] = Array.isArray(prices.body) ? prices.body : [];
            const pricing = tracer.startActiveSpan('checkout.compute_total', (span) => {
              let total = 0;
              for (const item of items) {
                const product = products.find((p) => p.id === item.product_id);
                if (!product) {
                  span.addEvent('price.not_found', { product_id: item.product_id });
                  span.setStatus({ code: SpanStatusCode.ERROR, message: `Price not found for ${item.product_id}` });
                  span.end();
                  return { missing: item.product_id };
                }
                total += product.price_cents * item.quantity;
              }
              span.setAttributes({ 'app.order.items_count': items.length, 'app.order.total_cents': total });
              span.end();
              return { total };
            });
            if ('missing' in pricing) {
              await compensate('price_not_found');
              return fail(502, `Price not found for ${pricing.missing}`, { downstream: 'service-b' });
            }
            const total_cents = pricing.total;

            // Step 4: D charges the payment.
            const charge = await sagaStep('saga.charge_payment', { 'peer.service': 'service-d', 'app.order.total_cents': total_cents }, () =>
              callDownstream('service-d', '/payments/charge', {
                method: 'POST',
                headers,
                body: JSON.stringify({ order_id, amount_cents: total_cents, idempotency_key: order_id }),
              }),
            );
            if (!charge.ok || charge.body?.status !== 'SUCCESS') {
              await compensate(charge.status === 402 ? 'payment_declined' : 'payment_error');
              if (charge.status === 402) return fail(402, charge.body?.message ?? 'Payment declined');
              return fail(502, 'Payment service error', { downstream: 'service-d', downstream_status: charge.status, downstream_reason: charge.body?.message });
            }
            charged = true;

            // Step 5: B settles the reservation (sold inventory remains deducted).
            // B's review: without this step, reservations for paid orders were never removed.
            // A failure here does not cancel the order (it has been paid); log it as ERROR,
            // because B will return the inventory when the reservation expires (TTL).
            await sagaStep(
              'saga.confirm_stock',
              { 'peer.service': 'service-b', 'app.reservation.id': reservation_id },
              async (span) => {
                try {
                  const confirm = await callDownstream('service-b', '/inventory/confirm', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ reservation_id }),
                  });
                  if (!confirm.ok) {
                    span.setStatus({ code: SpanStatusCode.ERROR, message: `confirm answered ${confirm.status}` });
                    logger.error(
                      { ...ctx(), reservation_id, downstream: 'service-b', downstream_status: confirm.status, reason: confirm.body?.message },
                      'inventory confirm failed: the reservation will expire and its stock come back',
                    );
                  }
                } catch (err) {
                  span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
                  logger.error({ ...ctx(), reservation_id, ...errorFields(err) }, 'inventory confirm failed: the reservation will expire and its stock come back');
                }
              },
            );

            // Step 6: confirm the order.
            sagaSpan.setAttribute('app.checkout.outcome', 'confirmed');
            logger.info({ ...ctx(), total_cents, reservation_id, transaction_id: charge.body.transaction_id }, 'checkout confirmed');
            return res.status(201).json({
              order_id,
              user_id,
              status: 'CONFIRMED',
              total_cents,
              reservation_id,
              transaction_id: charge.body.transaction_id,
            });
          } catch (err) {
            // Previously there was no compensation here, so inventory stayed reserved when D was unreachable.
            // Note: if D timed out, payment may still have succeeded; return the inventory anyway
            // and record it in the log (cause = downstream_error_after_reserve).
            if (reservation_id && !charged) await compensate('downstream_error_after_reserve');
            if (err instanceof DownstreamError) {
              return fail(err.code === 'TIMEOUT' ? 504 : 502, err.message, errorFields(err));
            }
            throw err;
          }
        } catch (err) {
          // Unexpected error: return a clean 500 without killing the process.
          return fail(500, 'Unexpected checkout error', errorFields(err));
        } finally {
          sagaSpan.end();
        }
      },
    );
  }),
);

// Error handler (must be registered AFTER the routes).
// express.json() throws on a malformed body: return a JSON 400 instead of Express's
// default HTML page. Any other error -> JSON 500.
app.use((err: { type?: string; status?: number; message?: string }, _req: Request, res: Response, _next: NextFunction) => {
  const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
  const message = err.type === 'entity.parse.failed' ? 'Malformed JSON body' : status < 500 ? err.message ?? 'Bad Request' : 'Unexpected error';
  if (status >= 500) {
    trace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    logger.error({ status_code: status, reason: message, ...errorFields(err) }, 'request rejected by error handler');
  } else {
    logger.warn({ status_code: status, reason: message }, 'request rejected by error handler');
  }
  res.status(status).json({ error: status < 500 ? 'Bad Request' : 'Internal Server Error', message, status_code: status });
});

app.listen(PORT, '0.0.0.0', () => {
  logger.info(
    { port: PORT, auth: AUTH_SERVICE_URL, catalog: CATALOG_SERVICE_URL, payment: PAYMENT_SERVICE_URL, timeout_ms: DOWNSTREAM_TIMEOUT_MS },
    'service started',
  );
});
