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

// Fail-fast : un appel vers A, B ou D ne peut pas dépasser ce délai (avant : 4 à 5 s d'attente DNS)
const DOWNSTREAM_TIMEOUT_MS = Number(process.env.DOWNSTREAM_TIMEOUT_MS ?? 2000);
const PROBE_TIMEOUT_MS = 1000;

// Contrat d'entrée de C (aligné sur celui de B : quantité = entier positif)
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

// Une Error se sérialise en {} : on extrait ce qui est utile (avant : err={} dans Loki)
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
// Crash = log FATAL dans Loki + vidage des exports OTel avant de quitter
// ==========================================
// Avant : le TypeError qui tuait C n'existait que dans `docker compose logs`, et le batch
// de spans de la requête fautive disparaissait avec le processus.
// restart: unless-stopped (docker-compose.yml) relance ensuite le conteneur.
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
// USE (CPU, mémoire, boucle d'événements) : fournies par instrumentation.ts
// (HostMetrics + RuntimeNodeInstrumentation).

const meter = metrics.getMeter(SERVICE_NAME, '1.1.0');

// Spans internes (cascade Jaeger)
const tracer = trace.getTracer(SERVICE_NAME, '1.1.0');

// R and E: counts every request, split by method, route and status code
// (l'exporter Prometheus ajoute "_total" -> http_requests_total)
const httpRequestsTotal = meter.createCounter('http_requests', {
  description: 'Total number of HTTP requests',
});

// D: measures how long each request takes, in seconds
const httpRequestDuration = meter.createHistogram('http_request_duration_seconds', {
  description: 'HTTP request duration in seconds',
  advice: { explicitBucketBoundaries: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.3, 0.5, 1, 2.5, 5] },
});

// Compensations de la saga (stock rendu à B) : released | failed
const sagaCompensations = meter.createCounter('saga_compensations', {
  description: 'Saga compensations (inventory release) by result',
});
// Séries créées à 0 dès le démarrage : sinon Prometheus ne voit pas la 1re compensation (increase = 0)
sagaCompensations.add(0, { result: 'released' });
sagaCompensations.add(0, { result: 'failed' });

// Même chose pour les codes d'erreur du checkout : une série qui naît à 2 donne increase() = 0,
// donc les PREMIÈRES erreurs d'un code après un (re)démarrage ne comptaient ni dans le SLO C1,
// ni dans le budget, ni dans « Errors » (vérifié : 2 × 504 et C1 restait à 100 %).
// Labels identiques à ceux du middleware ci-dessous (status_code en chaîne).
// 4xx : refus métier (400 validation, 401 jeton, 402 paiement refusé, 404 produit, 409 stock)
// 5xx : pannes (500 inattendue, 502 dépendance en erreur, 504 dépendance trop lente)
for (const status of [400, 401, 402, 404, 409, 500, 502, 504]) {
  httpRequestsTotal.add(0, { method: 'POST', route: '/orders/checkout', status_code: String(status) });
}

// Heure de démarrage : un redémarrage change cette valeur -> changes(process_start_time_seconds[1h])
meter
  .createObservableGauge('process_start_time_seconds', { description: 'Start time of the process since unix epoch in seconds' })
  .addCallback((result) => result.observe(STARTED_AT / 1000));

// Santé des dépendances (sonde /healthz de A, B et D toutes les 10 s) : 1 = joignable, 0 = non
const dependencyUp: Partial<Record<Downstream, number>> = {};
meter
  .createObservableGauge('checkout_dependency_up', { description: 'Dependency reachable from service C (1 = up, 0 = down)' })
  .addCallback((result) => {
    for (const [dependency, value] of Object.entries(dependencyUp)) {
      if (value !== undefined) result.observe(value, { dependency });
    }
  });

// Measures every request for the RED metrics (sans les routes techniques)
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
// Appels vers A, B, D : timeout + erreurs explicites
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

// Sonde des dépendances : hors traces (sinon une trace toutes les 10 s par dépendance)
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
    // Log seulement aux changements d'état (pas de bruit toutes les 10 s)
    if (previous === 1 && !up) logger.error({ dependency: name }, 'dependency down');
    if (previous === 0 && up) logger.info({ dependency: name }, 'dependency recovered');
  }
  return result;
}
void probeDependencies();
setInterval(() => void probeDependencies(), 10_000).unref();

// Une route async qui lève une exception -> error handler (500), au lieu de tuer le processus
const asyncRoute =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

// Span métier qui englobe une étape de la saga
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

// Liveness : le processus répond (utilisée par Prometheus "up" et pour le diagnostic)
app.get('/healthz', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: SERVICE_NAME,
    uptime_s: Math.round((Date.now() - STARTED_AT) / 1000),
    timestamp: new Date().toISOString(),
  });
});

// Readiness : C peut-il vraiment encaisser un checkout ? (A, B et D joignables)
// Avant : /healthz répondait "ok" même quand 100 % des checkouts échouaient (D arrêté).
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
// Validation du corps de la commande
// ==========================================
// Avant : {"items":[null]} lisait item.product_id sur null -> TypeError -> crash de C.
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
 * Workflow (chaque étape = un span saga.* dans Jaeger) :
 *   1. saga.verify_auth    : vérifie le jeton auprès de A (GET /auth/verify) -> user_id = celui du jeton
 *   2. saga.reserve_stock  : réserve le stock chez B (POST /inventory/reserve)
 *   3. saga.fetch_prices   : récupère les prix chez B (GET /products) + checkout.compute_total
 *   4. saga.charge_payment : encaisse chez D (POST /payments/charge)
 *   5. saga.confirm_stock  : solde la réservation chez B (POST /inventory/confirm) une fois le paiement accepté
 *   -  saga.compensate     : rend le stock à B (POST /inventory/release) dès qu'un échec survient après l'étape 2
 *   6. 201 Created { order_id, status: "CONFIRMED" }
 */
app.post(
  '/orders/checkout',
  asyncRoute(async (req: Request, res: Response<CheckoutResponse | ErrorResponse>) => {
    // Identifiant unique même pour 2 commandes reçues dans la même milliseconde
    // (il sert aussi de clé d'idempotence chez D)
    const order_id = `ORD-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const body = req.body as Partial<CheckoutRequest> | undefined;
    const claimed_user_id = typeof body?.user_id === 'string' ? body.user_id : undefined;
    let user_id: string | undefined; // renseigné seulement une fois le jeton vérifié par A

    // Champs communs à tous les logs de cette commande
    const ctx = () => ({ order_id, user_id, claimed_user_id });

    // C est le point d'entrée : le contexte du client devient un span link (voir instrumentation.ts)
    const incoming = context.active().getValue(INCOMING_CONTEXT_KEY) as SpanContext | undefined;

    return tracer.startActiveSpan(
      'saga.checkout',
      {
        attributes: { 'app.order.id': order_id },
        links: incoming ? [{ context: incoming, attributes: { 'link.reason': 'client traceparent (not used as parent)' } }] : [],
      },
      async (sagaSpan) => {
        // Répond une erreur et la logue : 5xx = ERROR (panne), 4xx = WARN (refus métier)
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
          // 1. Validation du corps
          const invalid = validateCheckout(body);
          if (invalid) return fail(400, invalid);
          const { items, payment_method } = body as CheckoutRequest;

          // 2. Le client doit fournir son jeton (obtenu via POST /auth/login sur A)
          const authorization = req.header('authorization');
          if (!authorization) return fail(401, 'Missing authorization token: log in on service A (POST /auth/login)');

          logger.info({ ...ctx(), items_count: items.length, payment_method }, 'checkout started');

          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          let reservation_id: string | undefined;
          let charged = false;

          // Compensation : rend le stock réservé, quel que soit l'échec (y compris réseau / timeout)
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
            // Étape 1 : A vérifie le jeton
            const auth = await sagaStep('saga.verify_auth', { 'peer.service': 'service-a' }, () =>
              callDownstream('service-a', '/auth/verify', { method: 'GET', headers: { ...headers, Authorization: authorization } }),
            );
            if (auth.status >= 500) {
              return fail(502, 'Authentication service error', { downstream: 'service-a', downstream_status: auth.status });
            }
            if (!auth.ok || !auth.body?.valid || typeof auth.body?.user_id !== 'string') {
              // On transmet la raison de A (ex. "Invalid or expired token") : le client sait qu'il doit se reconnecter
              const reason = auth.body?.message ? `Authentication failed: ${auth.body.message}` : 'Authentication failed';
              return fail(401, reason);
            }
            // La commande est passée au nom du titulaire du jeton, jamais du user_id du corps
            user_id = auth.body.user_id as string;
            sagaSpan.setAttribute('app.user.id', user_id);
            if (claimed_user_id && claimed_user_id !== user_id) {
              sagaSpan.addEvent('user_id.overridden', { claimed_user_id, token_user_id: user_id });
            }

            // Étape 2 : B réserve le stock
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

            // Étape 3 : prix (B) + calcul du total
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

            // Étape 4 : D encaisse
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

            // Étape 5 : B solde la réservation (le stock vendu reste décompté).
            // Review de B : sans cette étape, les réservations des commandes payées n'étaient
            // jamais purgées. Un échec ici n'annule pas la commande (elle est payée) : il est
            // logué en ERROR, car B rendra ce stock à l'expiration de la réservation (TTL).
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

            // Étape 6 : confirmation de la commande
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
            // Avant : aucune compensation ici -> le stock restait réservé quand D était injoignable.
            // NB : si D a expiré (timeout), le paiement a pu passer malgré tout ; on rend quand même le stock
            // et on le signale dans le log (cause = downstream_error_after_reserve).
            if (reservation_id && !charged) await compensate('downstream_error_after_reserve');
            if (err instanceof DownstreamError) {
              return fail(err.code === 'TIMEOUT' ? 504 : 502, err.message, errorFields(err));
            }
            throw err;
          }
        } catch (err) {
          // Erreur inattendue : 500 propre, sans tuer le processus
          return fail(500, 'Unexpected checkout error', errorFields(err));
        } finally {
          sagaSpan.end();
        }
      },
    );
  }),
);

// Gestionnaire d'erreurs (doit être déclaré APRÈS les routes).
// express.json() lève une erreur sur un corps mal formé : on répond un 400 en JSON
// au lieu de la page HTML par défaut d'Express. Toute autre erreur -> 500 en JSON.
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
