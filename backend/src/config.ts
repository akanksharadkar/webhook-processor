export interface Config {
  databaseUrl: string;
  maxAttempts: number;      // retry budget per "run" (initial + each manual retry)
  leaseSeconds: number;     // how long a claim is valid without a heartbeat
  backoffBaseMs: number;
  backoffMaxMs: number;
  pollMs: number;
  workerConcurrency: number;
  poolSize: number;
}

const int = (name: string, def: number): number => {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid env ${name}=${v}`);
  return n;
};

export function loadConfig(): Config {
  return {
    databaseUrl: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/webhooks',
    maxAttempts: Math.max(1, int('MAX_ATTEMPTS', 5)),
    leaseSeconds: Math.max(1, int('LEASE_SECONDS', 30)),
    backoffBaseMs: int('BACKOFF_BASE_MS', 1000),
    backoffMaxMs: int('BACKOFF_MAX_MS', 60000),
    pollMs: int('POLL_MS', 500),
    workerConcurrency: Math.max(1, int('WORKER_CONCURRENCY', 2)),
    poolSize: Math.max(2, int('PG_POOL_SIZE', 10)),
  };
}
export const CONFIG = 'CONFIG';
export const PG_POOL = 'PG_POOL';
