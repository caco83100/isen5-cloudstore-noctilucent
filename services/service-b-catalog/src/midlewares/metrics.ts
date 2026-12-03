import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import { metrics } from '@opentelemetry/api';
import { logInfo, logWarn, logError, LogAttributes } from './logger';

const meter = metrics.getMeter('service-b-catalog');

//Rate: number of requests
const httpRequestsTotal = meter.createCounter('http_requests_total', {
    description: 'Total number of HTTP requests'
})

//Duration: time taken to process requests
const httpRequestDuration = meter.createHistogram('http_request_duration_seconds', {
    description : 'Duration of HTTP requests (seconds)',
    unit: 's',
    advice: {
        explicitBucketBoundaries: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.3, 0.5, 1, 2.5, 5],
    }
})

/** Routes exposed by B and the methods they accept (also used for the JSON 404 / 405 answers). */
export const ROUTE_METHODS: Record<string, string[]> = {
  '/healthz': ['GET'],
  '/metrics': ['GET'],
  '/products': ['GET'],
  '/inventory/reserve': ['POST'],
  '/inventory/release': ['POST'],
  '/inventory/confirm': ['POST'],
};

// Error series created at 0 on start-up.
// A Prometheus counter only exists from its first increment: a series born at 2
// gives increase() = 0, so the FIRST errors of each status code after a (re)start
// were invisible to SLO 1, to the error budget and to "Errors" (seen on C: 2 x 504
// and SLO still at 100 %). Labels must match the middleware exactly (status_code as a string).
const KNOWN_ERRORS: Array<[method: string, route: string, status_codes: number[]]> = [
  ['POST', '/inventory/reserve', [400, 404, 409, 413, 500]],
  ['POST', '/inventory/release', [400, 404, 500]],
  ['POST', '/inventory/confirm', [400, 404, 500]],
  ['GET', '/products', [500]],
  ['GET', 'unmatched', [404]],
  ['POST', 'unmatched', [404]],
];
for (const [method, route, statusCodes] of KNOWN_ERRORS) {
  for (const status of statusCodes) {
    httpRequestsTotal.add(0, { method, route, status_code: String(status) });
  }
}

/**
 * Route label of a request, always from a bounded set (no cardinality explosion).
 * Peer review of B, dimension 1: a malformed JSON fails in express.json() before routing,
 * so req.route is undefined and these 400s were counted as route="unmatched", outside the
 * Rate and SLO panels. For a known path we now fall back to the path itself.
 */
export function resolveRoute(req: Request): string {
  if (req.route?.path) return req.route.path;
  return Object.prototype.hasOwnProperty.call(ROUTE_METHODS, req.path) ? req.path : 'unmatched';
}

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;
const NOT_LOGGED = new Set(['/metrics', '/healthz']); // probes: counted, not logged

/**
 * Records RED metrics for every request (except /metrics itself) and writes one
 * access log per request with its duration and a request id (peer review of B,
 * dimension 3: "no log contains the duration (duration_ms) or a request_id").
 */
export function metricsMiddleware(req: Request, res: Response, next: NextFunction) {
  if (req.path === '/metrics') {
    return next();
  }

  // Correlation id: the caller's X-Request-Id if it is safe, otherwise a new one
  const incoming = req.header('x-request-id');
  const requestId = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  res.locals.request_id = requestId;
  res.setHeader('X-Request-Id', requestId);

  const start = process.hrtime.bigint();

  res.on('finish', () => {
    const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
    const route = resolveRoute(req);
    const attributes = {
      method: req.method,
      route,
      status_code: String(res.statusCode),
    };
    httpRequestsTotal.add(1, attributes);
    httpRequestDuration.record(durationSeconds, attributes);

    if (NOT_LOGGED.has(req.path)) return;
    const fields: LogAttributes = {
      method: req.method,
      route,
      path: req.path,
      status_code: res.statusCode,
      duration_ms: Math.round(durationSeconds * 100_000) / 100, // 0.01 ms precision
      request_id: requestId,
    };
    if (res.statusCode >= 500) logError('HTTP request completed', fields);
    else if (res.statusCode >= 400) logWarn('HTTP request completed', fields);
    else logInfo('HTTP request completed', fields);
  });

  next();
}