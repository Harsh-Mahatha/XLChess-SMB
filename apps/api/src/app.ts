import express, { type Express } from 'express';
import { pinoHttp } from 'pino-http';
import type { Logger } from 'pino';
import type { Env } from './env.js';
import { errorHandler, notFoundHandler } from './http/errors.js';
import { buildOpenApiDocument } from './http/openapi.js';
import { securityHeaders } from './http/security.js';
import { adminRouter, type AdminRouteDeps } from './http/routes/admin.js';
import { feedbackRouter } from './http/routes/feedback.js';
import { healthRouter } from './http/routes/health.js';
import { reviewRouter, type ReviewRouteDeps } from './http/routes/review.js';
import { publicationsRouter } from './http/routes/publications.js';
import { schedulingRouter, type SchedulingRouteDeps } from './http/routes/scheduling.js';
import { operatorEntriesRouter } from './http/routes/operator-entries.js';
import { championshipsRouter, type ChampionshipRouteDeps } from './http/routes/championships.js';
import { eventsRouter, type EventsRouteDeps } from './http/routes/events.js';
import { workerRouter, type WorkerRouteDeps } from './http/routes/worker.js';
import { metricsRouter, type MetricsRouteDeps } from './http/routes/metrics.js';
import { workflowRouter, type WorkflowRouteDeps } from './http/routes/workflow.js';
import type { PublishDeps } from './publishing/service.js';

export const API_VERSION = '0.1.0';

export interface AppDeps {
  env: Env;
  logger: Logger;
  /** The reviewer API. Left out in tests and tools that only need the health route. */
  review?: ReviewRouteDeps;
  /** Publishing service deps. */
  publishing?: PublishDeps;
  /** Scheduling route deps. */
  scheduling?: SchedulingRouteDeps;
  /** Championship lifecycle route deps. */
  championships?: ChampionshipRouteDeps;
  /** Event ledger and detector routes (1.16). */
  events?: EventsRouteDeps;
  /** Job queue and opportunity retry routes (1.17). */
  workflow?: WorkflowRouteDeps;
  metrics?: MetricsRouteDeps;
  /** Home-PC worker protocol routes (1.18). */
  worker?: WorkerRouteDeps;
  /** Administrator worker, publish-mode, config override and audit routes (1.18). */
  admin?: AdminRouteDeps;
}

/**
 * App factory (no listen) so tests can mount it with Supertest.
 * Route groups per docs/ARCHITECTURE.md section 7 are mounted here as modules land:
 *   /v1/*        XLChess JWT   (review, admin)
 *   /worker/v1/* device token  (home-PC worker)
 */
export function createApp({
  env,
  logger,
  review,
  publishing,
  scheduling,
  championships,
  events,
  workflow,
  metrics,
  worker,
  admin,
}: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  if (env.SMB_TRUST_PROXY > 0) {
    app.set('trust proxy', env.SMB_TRUST_PROXY);
  }
  app.use(securityHeaders());
  app.use(pinoHttp({ logger }));
  app.use(express.json({ limit: '1mb' }));

  app.use(healthRouter(env, API_VERSION));
  app.get('/v1/openapi.json', (_req, res) => {
    res.json(buildOpenApiDocument(API_VERSION));
  });
  if (review) {
    app.use(reviewRouter(review));
    app.use(feedbackRouter({ verifier: review.verifier, db: review.read.db }));
  }
  if (publishing) {
    app.use(publicationsRouter({ verifier: review?.verifier, publishing }));
  }
  if (scheduling) {
    app.use(schedulingRouter(scheduling));
    app.use(operatorEntriesRouter({ verifier: scheduling.verifier, db: scheduling.db }));
  }
  if (championships) {
    app.use(championshipsRouter(championships));
  }
  if (events) {
    app.use(eventsRouter(events));
  }

  if (workflow) {
    app.use(workflowRouter(workflow));
  }
  if (metrics) {
    app.use(metricsRouter(metrics));
  }
  if (worker) {
    app.use(workerRouter(worker));
  }
  if (admin) {
    app.use(adminRouter(admin));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
