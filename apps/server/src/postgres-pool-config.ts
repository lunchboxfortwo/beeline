import type { PoolConfig } from 'pg';

export const JOB_STATEMENT_TIMEOUT_MS = 2_000;

export const JOB_LOCK_TIMEOUT_MS = 500;

export const APP_STATEMENT_TIMEOUT_MS = 5_000;

export const APP_POOL_WAIT_TIMEOUT_MS = 2_000;

export const ENRICHMENT_STATEMENT_TIMEOUT_MS = 750;

export const ENRICHMENT_POOL_WAIT_TIMEOUT_MS = 500;

export const HEALTH_STATEMENT_TIMEOUT_MS = 2_000;

export const HEALTH_POOL_WAIT_TIMEOUT_MS = 1_000;

export const MIGRATION_LOCK_TIMEOUT_MS = 1_000;

export const MIGRATION_STATEMENT_TIMEOUT_MS = 10 * 60_000;

export const APP_DATABASE_NAME = 'beeline_app';

export const ENRICHMENT_DATABASE_NAME = 'beeline_enrichment';

export const LONG_RUNNING_DATABASE_NAME = 'beeline_long_running';

export const DIAGNOSTICS_DATABASE_NAME = 'beeline_diagnostics';

export const MIGRATION_DATABASE_NAME = 'beeline_migration';


export function postgresPoolConfig(
  connectionString: string,
  maximumConnections: number,
  mode: 'app' | 'enrichment' | 'long-running' | 'diagnostics' | 'migration' = 'app',
): PoolConfig {
  return {
    connectionString,
    max: maximumConnections,
    // These latency-sensitive connections should not compile each complex read.
    options: '-c jit=off',
    // Half-open TCP connections (peer/NAT dropped without FIN/RST) never emit
    // an error on their own; keepalive probes eventually fail and surface the
    // dead connection so the pool can reclaim it instead of wedging.
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    // Keep idle connections. pg-pool otherwise closes them after 10 s, so each
    // burst opened new Neon backends that had to sign in, load catalog caches
    // and plan every large read again while the database CPU was busiest.
    idleTimeoutMillis: 0,
    application_name:
      mode === 'enrichment'
        ? ENRICHMENT_DATABASE_NAME
        : mode === 'long-running'
          ? LONG_RUNNING_DATABASE_NAME
          : mode === 'diagnostics'
            ? DIAGNOSTICS_DATABASE_NAME
            : mode === 'migration'
              ? MIGRATION_DATABASE_NAME
            : APP_DATABASE_NAME,
    ...(mode === 'app'
      ? {
          statement_timeout: APP_STATEMENT_TIMEOUT_MS,
          connectionTimeoutMillis: APP_POOL_WAIT_TIMEOUT_MS,
        }
      : mode === 'enrichment'
        ? {
            statement_timeout: ENRICHMENT_STATEMENT_TIMEOUT_MS,
            connectionTimeoutMillis: ENRICHMENT_POOL_WAIT_TIMEOUT_MS,
          }
        : mode === 'diagnostics'
          ? {
              statement_timeout: HEALTH_STATEMENT_TIMEOUT_MS,
              connectionTimeoutMillis: HEALTH_POOL_WAIT_TIMEOUT_MS,
            }
          : mode === 'migration'
            ? {
                connectionTimeoutMillis: APP_POOL_WAIT_TIMEOUT_MS,
                options: `-c jit=off -c lock_timeout=${MIGRATION_LOCK_TIMEOUT_MS}ms -c statement_timeout=${MIGRATION_STATEMENT_TIMEOUT_MS}ms`,
              }
            : {
              statement_timeout: JOB_STATEMENT_TIMEOUT_MS,
              options: `-c jit=off -c lock_timeout=${JOB_LOCK_TIMEOUT_MS}ms`,
              connectionTimeoutMillis: APP_POOL_WAIT_TIMEOUT_MS,
            }),
  };
}
