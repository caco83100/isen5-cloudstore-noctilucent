import { prometheusExporter } from './instrumentation';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { STATUS_CODES } from 'http';
import { context, trace, SpanStatusCode } from '@opentelemetry/api';
import { getRPCMetadata, RPCType } from '@opentelemetry/core';
import {
  Product,
  ReserveRequest,
  ReserveResponse,
  ReleaseRequest,
  ReleaseResponse,
  ConfirmRequest,
  ConfirmResponse,
  ErrorResponse,
} from './types';
import { getProducts } from './routes/getProducts';
import { reserveInventory } from './routes/reserveInventory';
import { releaseInventory } from './routes/releaseInventory';
import { confirmInventory } from './routes/confirmInventory';
import { metricsMiddleware, resolveRoute, ROUTE_METHODS } from './midlewares/metrics';
import { logInfo, logWarn, logError } from './midlewares/logger';
import { RESERVATION_TTL_MS, restock, takeExpiredReservations, totalUnits } from './models/catalog';
import { countReservationEvent } from './businessMetrics';

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8082;
const SERVICE_NAME = 'service-b-catalog';
const STARTED_AT = Date.now();

// ==========================================
// Internal spans (catalog store operations)
// ==========================================
// Each store operation gets its own span under the HTTP span, so the Jaeger
// waterfall shows the "database" step (here the in-memory catalog).
// Logs written inside fn() carry this span's span_id.
const tracer = trace.getTracer(SERVICE_NAME);

function withStoreSpan<T extends { status: number; reason?: string }>(operation: string, fn: () => T): T {
  return tracer.startActiveSpan(`catalog_store.${operation}`, (span) => {
    span.setAttributes({ 'db.system': 'in-memory', 'db.operation': operation });
    try {
      const result = fn();
      span.setAttribute('app.result.status_code', result.status);
      if (result.status >= 400 && result.reason) {
        // Peer review of B, dimension 2: the reason of a 400 / 404 was only in the logs.
        // It is now on the span (filterable in Jaeger) and as an event in the waterfall.
        span.setAttribute('app.rejection.reason', result.reason);
        span.addEvent('request.rejected', { reason: result.reason, status_code: result.status });
      }
      if (result.status === 409) {
        // Span event: business refusal visible directly in the waterfall
        span.addEvent('stock.insufficient');
      }
      return result;
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * Names the HTTP root span after the route when Express could not resolve it
 * (malformed JSON, wrong method). Peer review of B, dimension 2: these traces were
 * named "POST" with no route and did not show up in "Traces des réservations".
 */
function nameRootSpan(route: string): void {
  if (route === 'unmatched') return;
  const rpcMetadata = getRPCMetadata(context.active());
  if (rpcMetadata?.type === RPCType.HTTP) rpcMetadata.route = route;
}

/** One error contract for every refusal: { error, message, status_code } with the right label. */
function sendError(res: Response, status: number, message: string): void {
  res.status(status).json({ error: STATUS_CODES[status] ?? 'Error', message, status_code: status });
}

// Metrics first: requests rejected by express.json() (invalid JSON -> 400)
// are counted too, otherwise they would be invisible on the dashboard.
app.use(metricsMiddleware);
app.use(cors());
app.use(express.json());

// Operational health probe
app.get('/healthz', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: SERVICE_NAME,
    uptime_s: Math.round((Date.now() - STARTED_AT) / 1000),
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /metrics
 * Purpose: Prometheus exposition format endpoint (RED, USE and business metrics).
 */
app.get('/metrics', (_req: Request, res: Response<ErrorResponse>) => {
  prometheusExporter.getMetricsRequestHandler(_req, res);
});

// ==========================================
// Service Endpoints
// ==========================================

/**
 * GET /products
 * Purpose: Returns product list with stock counts.
 */
app.get('/products', (_req: Request, res: Response<Product[] | ErrorResponse>) => {
  try {
    const { status, body } = withStoreSpan('list_products', getProducts);
    res.status(status).json(body);
  } catch (err) {
    logError('Unexpected error', { route: '/products', status_code: 500, error: String(err) });
    sendError(res, 500, 'Unexpected error while listing products');
  }
});

/**
 * POST /inventory/reserve
 * Purpose: Locks requested items in stock (200 with reservation_id, 409 if stock is insufficient).
 */
app.post(
  '/inventory/reserve',
  (req: Request<{}, {}, ReserveRequest>, res: Response<ReserveResponse | ErrorResponse>) => {
    try {
      const { status, body } = withStoreSpan('reserve', () => reserveInventory(req.body));
      res.status(status).json(body);
    } catch (err) {
      logError('Unexpected error', { route: '/inventory/reserve', status_code: 500, error: String(err) });
      sendError(res, 500, 'Unexpected error while reserving stock');
    }
  }
);

/**
 * POST /inventory/release
 * Purpose: Releases previously reserved stock on rollback / checkout abort.
 */
app.post(
  '/inventory/release',
  (req: Request<{}, {}, ReleaseRequest>, res: Response<ReleaseResponse | ErrorResponse>) => {
    try {
      const { status, body } = withStoreSpan('release', () => releaseInventory(req.body));
      res.status(status).json(body);
    } catch (err) {
      logError('Unexpected error', { route: '/inventory/release', status_code: 500, error: String(err) });
      sendError(res, 500, 'Unexpected error while releasing stock');
    }
  }
);

/**
 * POST /inventory/confirm
 * Purpose: Settles a reservation once the order is paid (the stock stays out).
 */
app.post(
  '/inventory/confirm',
  (req: Request<{}, {}, ConfirmRequest>, res: Response<ConfirmResponse | ErrorResponse>) => {
    try {
      const { status, body } = withStoreSpan('confirm', () => confirmInventory(req.body));
      res.status(status).json(body);
    } catch (err) {
      logError('Unexpected error', { route: '/inventory/confirm', status_code: 500, error: String(err) });
      sendError(res, 500, 'Unexpected error while confirming the reservation');
    }
  }
);

// Unknown route or wrong method (registered AFTER the routes).
// Peer review of B, dimensions 3 & 4: Express answered an HTML page and wrote no log,
// so a misconfigured client or a scan was invisible in Loki.
app.use((req: Request, res: Response) => {
  const allowed = ROUTE_METHODS[req.path];
  const route = resolveRoute(req);
  nameRootSpan(route);
  if (allowed) {
    res.setHeader('Allow', allowed.join(', '));
    logWarn('Request rejected: method not allowed', {
      route,
      method: req.method,
      path: req.path,
      status_code: 405,
      reason: 'method_not_allowed',
    });
    return sendError(res, 405, `${req.method} is not allowed on ${req.path} (allowed: ${allowed.join(', ')})`);
  }
  logWarn('Request rejected: unknown route', {
    route,
    method: req.method,
    path: req.path,
    status_code: 404,
    reason: 'route_not_found',
  });
  return sendError(res, 404, `No route ${req.method} ${req.path}`);
});

// Error handler (must be registered AFTER the routes).
// express.json() throws on a malformed body: answer a JSON 400 instead of
// Express's default HTML error page. Any other error -> JSON 500.
app.use((err: { type?: string; status?: number; message?: string }, req: Request, res: Response, _next: NextFunction) => {
  const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
  const message = err.type === 'entity.parse.failed' ? 'Malformed JSON body' : status < 500 ? err.message ?? 'Bad Request' : 'Unexpected error';
  // Route and method in the log (peer review of B, dimension 3), and on the root span.
  const route = resolveRoute(req);
  nameRootSpan(route);
  const fields = { route, method: req.method, status_code: status, reason: message };
  if (status >= 500) {
    trace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    logError('Request rejected by error handler', fields);
  } else {
    logWarn('Request rejected by error handler', fields);
  }
  // 413 is now labelled "Payload Too Large", not "Bad Request"
  sendError(res, status, message);
});

// ==========================================
// Reservation expiry (peer review of B, dimension 4)
// ==========================================
// A reservation neither confirmed (paid order) nor released (compensation) within
// RESERVATION_TTL_MS is abandoned (e.g. C crashed mid-saga): its stock comes back.
// One span per sweep that expired something (none otherwise: no trace noise).
const SWEEP_INTERVAL_MS = Math.min(10_000, RESERVATION_TTL_MS);
setInterval(() => {
  const now = Date.now();
  const expired = takeExpiredReservations(now);
  if (expired.length === 0) return;
  tracer.startActiveSpan('catalog_store.expire_reservations', (span) => {
    span.setAttributes({ 'db.system': 'in-memory', 'db.operation': 'expire', 'app.reservations.expired': expired.length });
    for (const { reservation_id, reservation } of expired) {
      restock(reservation.items);
      logWarn('Reservation expired: stock returned', {
        reservation_id,
        reason: 'reservation_expired',
        units: totalUnits(reservation.items),
        age_ms: now - reservation.created_at,
        ttl_ms: RESERVATION_TTL_MS,
      });
    }
    countReservationEvent('expired', expired.length);
    span.end();
  });
}, SWEEP_INTERVAL_MS).unref();

app.listen(PORT, '0.0.0.0', () => {
  logInfo('Service started', { port: PORT, reservation_ttl_ms: RESERVATION_TTL_MS });
});
