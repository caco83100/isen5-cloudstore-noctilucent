import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { ChargeRequest, ChargeResponse, ErrorResponse } from './types';
import { randomUUID } from 'crypto';
import { trace, SpanStatusCode, metrics } from '@opentelemetry/api'; // Oui j'aurais pu le concaténer avec l'import de metrics mais je préfère garder les choses séparément.
import { logs, SeverityNumber } from '@opentelemetry/api-logs';

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8084;
const SERVICE_NAME = 'service-d-payment';

const idempotencyStore = new Map<string, ChargeResponse>();

const tracer = trace.getTracer(SERVICE_NAME); // Avec ça je vais pouvoir créer des spans personnalisés.

// ==============================
// Mes paramètres de simulation :
// ==============================
const PAYMENT_LATENCY_MS = 800; // On fixe une latence arbitraire de 800ms.
const PAYMENT_DECLINE_RATE = 0.3;

// ===================================
// Début de ma fonciton pour les logs.
// ===================================
type LogLevel = 'info' | 'warn' | 'error';

// Logger OpenTelemetry : les logs émis ici partent au Collector puis dans Loki.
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

  // Même log envoyé à Loki. Le SDK y attache tout seul le trace_id / span_id
  // du span actif -> lien "View trace in Jaeger" dans Grafana.
  otelLogger.emit({
    severityNumber: SEVERITY[level],
    severityText: level.toUpperCase(),
    body: message,
    attributes, // order_id, payment_status... deviennent des champs filtrables dans Loki
  });
}
// =================================
// Fin de ma fonciton pour les logs.
// =================================


app.use(cors());
// express.json() is registered after the metrics middleware (below), so that
// requests with invalid JSON (400) are counted in the RED metrics too.

/* J'ai déplacé le healthz en bas */


// ==========================================
// Mon espace réservé à faire /metrics
// Donc sortez d'ma plouze ! >:[
// ==========================================
import { prometheusExporter } from './instrumentation';


// Ici on récupère le système de métrique auquel nous allons intégrer certaines méthodes (notamment un compteur)
const meter = metrics.getMeter(SERVICE_NAME);

// Ici on crée notre compteur de requêtes.
const httpRequests = meter.createCounter('http_requests', {
  description: 'Total des requêtes HTTP terminées',
  unit: '{request}',  // On annonce que nous allons compter des requêtes, ce n'est pas obligatoire de préciser mais c'est mieux pour la documentation. (Oui, la librairie semble comprendre 'request')
});

// On initialise notre histogram.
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

// Séries d'erreur créées à 0 au démarrage.
// Un compteur Prometheus n'existe qu'à sa première incrémentation : une série qui naît à 2
// donne increase() = 0, donc les PREMIÈRES erreurs d'un code après un (re)démarrage ne
// comptaient ni dans le SLO D1 (5xx), ni dans le budget, ni dans « Errors ».
// Labels identiques à ceux du middleware ci-dessous (status_code en chaîne).
const KNOWN_ERRORS: Array<[method: string, route: string, status_codes: number[]]> = [
  ['POST', '/payments/charge', [400, 402, 500]], // validation, paiement refusé, erreur interne
  ['POST', 'unmatched', [400, 404, 413]], // JSON malformé, route inconnue, corps trop gros
  ['GET', 'unmatched', [404]],
];
for (const [method, route, statusCodes] of KNOWN_ERRORS) {
  for (const status of statusCodes) {
    const attributes = { method, route, status_code: String(status) };
    httpRequests.add(0, attributes);
    httpErrors.add(0, attributes);
  }
}

// Ici on a notre fonction qui va définir le comportement [du service ?] pour chaque traitement de requêtes.
app.use((req: Request, res: Response, next) => {
  // On ne compte pas le scraping de /metrics
  // dans les métriques métier.
  if (req.path === '/metrics') {
    return next();
  }

  const start = process.hrtime.bigint();

  res.on('finish', () => {
    const durationSeconds =
      Number(process.hrtime.bigint() - start) / 1e9;

    // À la fin de la requête, Express a normalement
    // résolu la route et fixé le statut HTTP.
    // req.route est undefined pour une route inconnue ou un JSON invalide
    // (express.json échoue avant le routage) : ne jamais lire req.route.path ici,
    // une exception dans ce listener 'finish' ferait planter tout le processus.
    const route = req.route?.path ?? 'unmatched';

    const attributes = {
      method: req.method,
      route,
      status_code: String(res.statusCode),
    };

    httpRequests.add(1, attributes);  // Nombre total de requêtes.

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
 * TODO [Lab 2]: Install OpenTelemetry and implement RED metrics collection (http_requests_total, http_request_duration_seconds). Pour ça on va utiliser OpenTelemetry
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
      // Fonction pour centraliser les refus.
      const rejectValidation = (reason: string) => {
        // Indiquer que le traitement du paiement a échoué.
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: reason,
        });

        // Ajouter des informations consultables dans Jaeger.
        span.setAttribute('error.type', 'validation_error');
        span.setAttribute('validation.reason', reason);
        span.setAttribute('http.response.status_code', 400);

        // Envoyer également un log dans Loki.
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
        // On vérifie que le corps de la requête est correctement structuré.
        const body: unknown = req.body;

        if (
          body === null ||
          typeof body !== 'object' ||
          Array.isArray(body)
        ) {
          // (le log WARN est écrit par rejectValidation : pas de second log ici)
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

        // Vérification de la clé d'idempotence.
        if (
          typeof idempotency_key !== 'string' ||
          idempotency_key.trim().length === 0
        ) {
          missingFields.push('idempotency_key');
        }

        // Vérification de l'identifiant de commande.
        if (
          typeof order_id !== 'string' ||
          order_id.trim().length === 0
        ) {
          missingFields.push('order_id');
        }

        // Vérification du montant.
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
        // Ajout d'informations métier au span.
        span.setAttribute('payment.order_id', order_id);
        span.setAttribute('payment.amount_cents', amount_cents);

        // Vérification de l'idempotence.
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

        // Simulation de la latence du prestataire.
        await new Promise<void>((resolve) => {
          setTimeout(resolve, PAYMENT_LATENCY_MS);
        });

        // Simulation d'un refus ou d'une acceptation.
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

        // Mémorisation de la réponse.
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
        // Enregistrement de l'erreur dans la trace.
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
        // Le span est toujours terminé, même en cas de retour anticipé.
        span.end();
      }
    });
  }
);

// Gestionnaire d'erreurs (doit être déclaré APRÈS les routes).
// express.json() lève une erreur sur un corps mal formé : on répond un 400 en JSON
// au lieu de la page HTML par défaut d'Express. Toute autre erreur -> 500 en JSON.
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
