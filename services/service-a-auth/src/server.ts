import './observability/instrumentation'; // Ensure the SDK starts before the rest of the app.
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import { LoginRequest, TokenResponse, AuthVerifyResponse, ErrorResponse } from './types/auth';
import { trace, context, propagation, metrics, SpanStatusCode } from '@opentelemetry/api';
import { prometheusExporter, LATENCY_BUCKETS_S } from './observability/instrumentation'; // Import the shared instance.
import { log, clip } from './observability/logger';

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8081;
const JWT_SECRET = process.env.JWT_SECRET || 'ma_cle_secrete_par_defaut';
const USING_DEFAULT_SECRET = !process.env.JWT_SECRET;
const SERVICE_NAME = 'service-a-auth';

// Input limits: a login request body never needs 100 KB.
const BODY_LIMIT = '10kb';
const MAX_USERNAME_LEN = 128;
const MAX_PASSWORD_LEN = 256;

// ==========================================
// Metrics
// ==========================================
const meter = metrics.getMeter(SERVICE_NAME);

// RED: all HTTP requests
const requestCounter = meter.createCounter('http_requests_total', { description: 'Total number of HTTP requests' });
const requestDuration = meter.createHistogram('http_request_duration_seconds', {
  description: 'Duration of HTTP requests in seconds',
  unit: 's',
  // Buckets are in seconds, with fine-grained boundaries below 5 ms (A responds in 1-5 ms).
  // Keep the 0.1 bucket for the dashboard's "< 100 ms" SLOs.
  advice: { explicitBucketBoundaries: LATENCY_BUCKETS_S },
});

// BUSINESS: what the 4xx responses tell us (bounded values -> no cardinality explosion)
//   result = success | missing_credentials | invalid_field_types | field_too_long | invalid_credentials
const loginCounter = meter.createCounter('auth_login_total', { description: 'Login attempts, by result' });
//   result = valid | token_missing | token_expired | token_invalid | token_not_active
const verifyCounter = meter.createCounter('auth_token_verify_total', { description: 'Token verifications, by result' });

// Initialize known series to 0.
// A Prometheus counter does not exist until its first increment: it appears at 1,
// which rate() does not see as an increase. Without this initialization, the FIRST
// rejection of each type after A starts would be invisible on the dashboard (flat at 0).
// Attributes must match those in the middleware (status_code as a number).
for (const result of ['success', 'missing_credentials', 'invalid_field_types', 'field_too_long', 'invalid_credentials']) {
  loginCounter.add(0, { result });
}
for (const result of ['valid', 'token_missing', 'token_expired', 'token_invalid', 'token_not_active']) {
  verifyCounter.add(0, { result });
}
const KNOWN_REFUSALS: Array<[method: string, route: string, status_code: number]> = [
  ['POST', '/auth/login', 400], // missing fields, wrong types, oversized values, malformed JSON
  ['POST', '/auth/login', 401], // invalid credentials
  ['POST', '/auth/login', 413], // body > 10 KB
  ['GET', '/auth/verify', 401], // missing, expired, or invalid token
  ['GET', 'unmatched', 404], // unknown route
  ['POST', 'unmatched', 404],
  // 5xx responses count toward availability SLOs A1/A2. Without a series initialized to 0,
  // the first failures after a (re)start produced increase() = 0, leaving the SLO at 100%.
  ['POST', '/auth/login', 500],
  ['GET', '/auth/verify', 500],
];
for (const [method, route, status_code] of KNOWN_REFUSALS) {
  requestCounter.add(0, { route, method, status_code });
}

// Internal spans (Jaeger waterfall): user store, JWT signing, and verification.
const tracer = trace.getTracer(SERVICE_NAME);

app.use(cors());

// Technical routes excluded from access logs (see below).
const NOISY_ROUTES = new Set(['/metrics', '/healthz']);

// Mark a rejected request so its reason is included in the access log, span, and metric.
function setReason(res: Response, reason: string): void {
  res.locals.reason = reason;
  trace.getActiveSpan()?.setAttribute('app.rejection.reason', reason);
}

// Global middleware for collecting RED metrics.
app.use((req, res, next) => {
  const startTime = process.hrtime();
  res.on('finish', () => {
    const duration = process.hrtime(startTime);
    const durationInSeconds = duration[0] + duration[1] / 1e9;
    // 'unmatched' prevents cardinality from exploding due to unknown URLs (404).
    // express.json() is mounted on the route (see /auth/login), so even invalid or
    // oversized JSON is attributed to /auth/login rather than 'unmatched'.
    const route = req.route?.path || 'unmatched';
    const attributes = { route, method: req.method, status_code: res.statusCode };
    requestCounter.add(1, attributes);
    requestDuration.record(durationInSeconds, attributes);

    // One access log per request, correlated with the trace through the active context.
    // No logs for technical probes (Prometheus scrapes /metrics every 5 s and Docker
    // calls /healthz); they are still counted in the metrics.
    if (NOISY_ROUTES.has(route)) return;
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    log(level, `${req.method} ${route} -> ${res.statusCode}`, {
      method: req.method,
      route,
      status_code: res.statusCode,
      duration_ms: Math.round(durationInSeconds * 100000) / 100,
      reason: res.locals.reason, // Set for every 4xx rejection: why the request was rejected.
      user_id: res.locals.userId,
    });
  });
  next();
});

// Operational health probe
app.get('/healthz', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: SERVICE_NAME,
    timestamp: new Date().toISOString(),
  });
});

app.get('/metrics', (req: Request, res: Response) => {
  prometheusExporter.getMetricsRequestHandler(req, res);
});

// ==========================================
// Service Endpoints
// ==========================================

/**
 * POST /auth/login
 * Accepts customer credentials, issues a JWT.
 * express.json() is declared HERE (not globally): if the body is invalid,
 * Express has already resolved the route, so the request remains labeled /auth/login
 * in metrics, logs, and traces.
 */
app.post('/auth/login', express.json({ limit: BODY_LIMIT }), (req: Request<{}, {}, LoginRequest>, res: Response<TokenResponse | ErrorResponse>) => {
  const { username, password } = (req.body ?? {}) as LoginRequest;
  const activeSpan = trace.getActiveSpan();

  // 1. Validate the request shape.
  if (!username || !password) {
    setReason(res, 'missing_credentials');
    loginCounter.add(1, { result: 'missing_credentials' });
    log('warn', 'Login rejected: username or password missing', { route: '/auth/login', reason: 'missing_credentials', status_code: 400 });
    return res.status(400).json({ error: 'Bad Request', message: 'Username and password are required', status_code: 400 });
  }
  if (typeof username !== 'string' || typeof password !== 'string') {
    setReason(res, 'invalid_field_types');
    loginCounter.add(1, { result: 'invalid_field_types' });
    log('warn', 'Login rejected: username and password must be strings', { route: '/auth/login', reason: 'invalid_field_types', status_code: 400 });
    return res.status(400).json({ error: 'Bad Request', message: 'Username and password must be strings', status_code: 400 });
  }
  if (username.length > MAX_USERNAME_LEN || password.length > MAX_PASSWORD_LEN) {
    setReason(res, 'field_too_long');
    loginCounter.add(1, { result: 'field_too_long' });
    log('warn', 'Login rejected: username or password too long', { route: '/auth/login', reason: 'field_too_long', status_code: 400, username_length: username.length });
    return res.status(400).json({ error: 'Bad Request', message: 'Username or password too long', status_code: 400 });
  }

  // 2. Check credentials (mock).
  // Internal "user_store.find" span: simulates a query to the user database.
  const credentialsOk = tracer.startActiveSpan('user_store.find', (span) => {
    span.setAttributes({ 'db.system': 'in-memory', 'db.operation': 'find_user', 'app.username': clip(username, 64) });
    const ok = username === 'alice' && password === 'mon_password';
    span.setAttribute('app.user.found', ok);
    // Invalid credentials are a client error (401), not a service failure; add the reason as an event.
    if (!ok) span.addEvent('login.rejected', { reason: 'invalid_credentials' });
    span.end();
    return ok;
  });

  if (!credentialsOk) {
    setReason(res, 'invalid_credentials');
    loginCounter.add(1, { result: 'invalid_credentials' });
    log('warn', 'Login failed: invalid credentials', { route: '/auth/login', reason: 'invalid_credentials', status_code: 401, username: clip(username, 64) });
    return res.status(401).json({ error: 'Unauthorized', message: 'Invalid credentials', status_code: 401 });
  }

  // 3. Simulated authentication succeeded.
  const userId = 'user-alice-id';
  const expiresInSeconds = 3600; // 1 hour
  const tokenPayload = { user_id: userId, username };

  const token = tracer.startActiveSpan('token.sign', (span) => {
    span.setAttribute('auth.token.expires_in_s', expiresInSeconds);
    const signed = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: expiresInSeconds });
    span.end();
    return signed;
  });

  // 4. Trace context and baggage.
  res.locals.userId = userId;
  loginCounter.add(1, { result: 'success' });
  activeSpan?.setAttribute('app.user.id', userId);
  const currentBaggage = propagation.getBaggage(context.active()) || propagation.createBaggage();
  const updatedBaggage = currentBaggage.setEntry('user_id', { value: userId });
  context.with(propagation.setBaggage(context.active(), updatedBaggage), () => {
    log('info', 'User logged in', { route: '/auth/login', user_id: userId });
  });

  return res.status(200).json({ token, user_id: userId, expires_in: expiresInSeconds });
});

/**
 * GET /auth/verify
 * Validates token in Authorization header: Bearer <token>.
 */
app.get('/auth/verify', (req: Request, res: Response<AuthVerifyResponse | ErrorResponse>) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const activeSpan = trace.getActiveSpan();

  // Missing or malformed token in the header.
  if (!token) {
    setReason(res, 'token_missing');
    verifyCounter.add(1, { result: 'token_missing' });
    log('warn', 'Verify rejected: Authorization header missing or not "Bearer <token>"', { route: '/auth/verify', reason: 'token_missing', status_code: 401 });
    return res.status(401).json({ error: 'Unauthorized', message: 'Missing or malformed authorization token', status_code: 401 });
  }

  try {
    // Internal "token.verify" span: JWT signature and expiration.
    // A rejected token adds a span event (the rejection reason) instead of an error:
    // this is a client error (401), not a Service A failure.
    const decoded = tracer.startActiveSpan('token.verify', (span) => {
      try {
        const payload = jwt.verify(token, JWT_SECRET) as { user_id: string; username?: string; roles?: string[] };
        span.setAttribute('auth.token.valid', true);
        return payload;
      } catch (err) {
        span.setAttribute('auth.token.valid', false);
        span.addEvent('token.rejected', { reason: (err as Error).name });
        throw err;
      } finally {
        span.end();
      }
    });

    res.locals.userId = decoded.user_id;
    verifyCounter.add(1, { result: 'valid' });
    activeSpan?.setAttribute('app.user.id', decoded.user_id);
    const currentBaggage = propagation.getBaggage(context.active()) || propagation.createBaggage();
    const updatedBaggage = currentBaggage.setEntry('user_id', { value: decoded.user_id });

    context.with(propagation.setBaggage(context.active(), updatedBaggage), () => {
      log('info', 'Token verified', { route: '/auth/verify', user_id: decoded.user_id });
    });

    return res.status(200).json({ valid: true, user_id: decoded.user_id, roles: decoded.roles });
  } catch (error) {
    // The exact rejection reason (expired token, invalid signature, etc.) is in the log, metric, and span.
    const name = (error as Error).name;
    const reason = name === 'TokenExpiredError' ? 'token_expired' : name === 'NotBeforeError' ? 'token_not_active' : 'token_invalid';
    const detail: Record<string, string | undefined> = {
      token_expired: 'Verify rejected: token expired',
      token_not_active: 'Verify rejected: token not yet active',
      token_invalid: 'Verify rejected: token malformed or bad signature',
    };
    // For an expired token, retrieve its owner (read WITHOUT verification; informational only).
    const claimed = reason === 'token_expired' ? (jwt.decode(token) as unknown as { user_id?: string } | null) : null;
    const expiredAt = (error as { expiredAt?: Date }).expiredAt;
    setReason(res, reason);
    verifyCounter.add(1, { result: reason });
    log('warn', detail[reason] as string, {
      route: '/auth/verify',
      reason,
      status_code: 401,
      claimed_user_id: claimed?.user_id,
      expired_at: expiredAt ? new Date(expiredAt).toISOString() : undefined,
    });
    return res.status(401).json({ error: 'Unauthorized', message: 'Invalid or expired token', status_code: 401 });
  }
});

// Unknown routes: return JSON (rather than Express's default HTML page) and write a log.
app.use((req: Request, res: Response) => {
  setReason(res, 'route_not_found');
  log('warn', 'Route not found', { route: 'unmatched', reason: 'route_not_found', status_code: 404, method: req.method, path: clip(req.path, 100) });
  res.status(404).json({ error: 'Not Found', message: `Route ${req.method} ${clip(req.path, 100)} does not exist`, status_code: 404 });
});

// Error handler (must be registered AFTER the routes).
// express.json() throws on a malformed or oversized body; return a JSON response.
// Any other error -> JSON 500.
app.use((err: { type?: string; status?: number; message?: string }, req: Request, res: Response, _next: NextFunction) => {
  const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
  const reason =
    err.type === 'entity.parse.failed' ? 'malformed_json' : err.type === 'entity.too.large' ? 'body_too_large' : status < 500 ? 'bad_request' : 'unexpected_error';
  const message = err.type === 'entity.parse.failed' ? 'Malformed JSON body' : status < 500 ? err.message ?? 'Bad Request' : 'Unexpected error';
  if (status >= 500) {
    trace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
  }
  setReason(res, reason);
  log(status >= 500 ? 'error' : 'warn', 'Request rejected by error handler', {
    reason,
    detail: message,
    status_code: status,
    method: req.method,
    route: req.route?.path ?? 'unmatched',
  });
  res.status(status).json({ error: status < 500 ? 'Bad Request' : 'Internal Server Error', message, status_code: status });
});

// A silent crash is the worst case: log it before exiting (Docker restarts the container).
process.on('unhandledRejection', (reason) => {
  log('error', 'Unhandled promise rejection', { reason: String(reason) });
});
process.on('uncaughtException', (err) => {
  log('error', 'Uncaught exception, shutting down', { reason: err.message });
  setTimeout(() => process.exit(1), 1500); // Allow the OTLP exporter to send this final log.
});

app.listen(PORT, '0.0.0.0', () => {
  log('info', `${SERVICE_NAME} listening on port ${PORT}`, { port: PORT });
  if (USING_DEFAULT_SECRET) {
    log('warn', 'JWT_SECRET is not set: using the default signing key. Define JWT_SECRET in docker-compose.yml.', { reason: 'default_jwt_secret' });
  }
});
