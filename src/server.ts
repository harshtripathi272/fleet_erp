import { app } from './app.js';
import { env } from './config/env.js';
import { connectRedis, disconnectRedis } from './core/cache/redis.js';
import { connectMongo, disconnectMongo } from './core/db/mongo.js';
import { forEachCompany } from './core/tenancy/context.js';
import { ensureFirstDeveloper } from './modules/platform/developers.service.js';
import { loadTenants, startPlatform } from './modules/platform/tenants.service.js';
import { logger } from './core/logger/index.js';
import { startMaintenanceWorker, stopMaintenanceWorker } from './modules/maintenance/maintenance.service.js';
import { startExpiryWorker, stopExpiryWorker } from './modules/compliance/expiryReminders.js';
import { settleSends, startOutboxWorker, stopOutboxWorker } from './modules/messaging/dispatcher.js';
import { startEscalationWorker, stopEscalationWorker } from './modules/operations/escalation.js';
import { startTemplateRefresh, stopTemplateRefresh } from './modules/messaging/whatsapp/service.js';
import { refreshRegional } from './modules/company/regional.js';

await connectMongo();
// Every company on this server (multi-tenant), each in its own database: the existing database becomes the first
// company once, then each active company starts (indexes, roles, migrations, its company file and first Owner for
// the first company, regional formats, default messages).
const started = await startPlatform();
for (const r of started.filter((x) => !x.ok)) logger.error({ company: r.slug, error: r.error }, 'A company did not start; the others did');
await ensureFirstDeveloper();
// With several instances, a change saved on one reaches the others within a minute: each company's formats, and the list.
setInterval(() => {
  loadTenants()
    .then(() => forEachCompany(() => refreshRegional(), (err, t) => logger.error({ err, company: t.slug }, 'Could not refresh the regional settings')))
    .catch((err) => logger.error({ err }, 'Could not read the list of companies'));
}, 60_000).unref();
await connectRedis();
// Retries and delayed messages go out from here: only in the server, so scripts and tests that load the app don't start it.
startOutboxWorker();
if (env.IN_PROCESS_JOBS) {
  startEscalationWorker();
  // WhatsApp templates' standing at Meta, read once a day (#112).
  startTemplateRefresh();
  startMaintenanceWorker();
  startExpiryWorker();
}

const server = app.listen(env.PORT, env.HOST, () => {
  logger.info({ host: env.HOST, port: env.PORT, environment: env.NODE_ENV }, 'Server started');
  if (env.CONSOLE_ENABLED) logger.info({ url: `http://${env.HOST}:${env.PORT}/console/` }, 'API test console available');
});

let stopping = false;
function shutdown(reason: string, exitCode: number) {
  process.exitCode = Math.max(Number(process.exitCode ?? 0), exitCode);
  if (stopping) return;
  stopping = true;
  logger.info({ reason }, 'Draining requests before shutdown');
  const timer = setTimeout(() => {
    logger.fatal({}, 'Shutdown deadline exceeded');
    server.closeAllConnections();
    process.exit(1);
  }, env.SHUTDOWN_TIMEOUT_MS);
  timer.unref();
  server.close(async (err) => {
    clearTimeout(timer);
    if (err) { logger.error({ err }, 'Shutdown failed'); process.exitCode = 1; }
    stopOutboxWorker();
    stopEscalationWorker();
    stopTemplateRefresh();
    stopMaintenanceWorker();
    stopExpiryWorker();
    await settleSends();
    await Promise.allSettled([disconnectMongo(), disconnectRedis()]);
    logger.info({}, 'Server stopped');
    logger.flush();
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception');
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (err) => {
  logger.fatal({ err }, 'Unhandled rejection');
  shutdown('unhandledRejection', 1);
});
server.on('error', (err) => {
  logger.fatal({ err }, 'Server failed');
  process.exitCode = 1;
});
