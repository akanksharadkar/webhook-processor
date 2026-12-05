import { Pool } from 'pg';
import { Config, loadConfig } from '../src/config';
import { migrate } from '../src/database/migrate';
import { QueueService } from '../src/queue/queue.service';
import { processClaim } from '../src/worker/process-claim';

process.env.DATABASE_URL ??= 'postgres://postgres:postgres@localhost:5432/webhooks_test';

const cfg: Config = { ...loadConfig(), maxAttempts: 3, leaseSeconds: 30, backoffBaseMs: 0, backoffMaxMs: 0, poolSize: 30 };
const instant = async () => undefined; // don't really sleep in tests

let pool: Pool;
let q: QueueService;

beforeAll(async () => {
  pool = new Pool({ connectionString: cfg.databaseUrl, max: cfg.poolSize });
  await migrate(pool);
  q = new QueueService(pool, cfg);
});
beforeEach(async () => {
  await pool.query('TRUNCATE processed_orders, processing_attempts, events RESTART IDENTITY CASCADE');
});
afterAll(() => pool.end());

/** A worker: claim/process until nothing is runnable. */
async function drain(workerId: string): Promise<number> {
  let n = 0;
  for (;;) {
    const c = await q.claim(workerId);
    if (!c) return n;
    await processClaim(q, cfg, c, instant);
    n++;
  }
}
const count = async (sql: string, params: any[] = []) => (await pool.query(sql, params)).rows[0].n as number;
const expireLease = (id: string) =>
  pool.query(`UPDATE events SET lease_expires_at = now() - interval '1 second' WHERE event_id = $1`, [id]);

describe('duplicate protection', () => {
  it('25 simultaneous deliveries (some with different payloads) => 1 event, first payload kept, 1 processed row', async () => {
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => q.ingest('evt_dup', 'order.created', { orderId: 'ORD-1', v: i % 2 })),
    );
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(await count('SELECT count(*)::int AS n FROM events')).toBe(1);

    // two workers racing over it
    await Promise.all([drain('w1'), drain('w2')]);
    expect(await count('SELECT count(*)::int AS n FROM processed_orders WHERE event_id = $1', ['evt_dup'])).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM processing_attempts')).toBe(1);
  });

  it('keeps the FIRST payload when a later delivery differs', async () => {
    await q.ingest('evt_x', 'order.created', { orderId: 'A' });
    const r = await q.ingest('evt_x', 'order.created', { orderId: 'B' });
    expect(r).toEqual({ duplicate: true, payloadMismatch: true });
    const ev = await q.get('evt_x');
    expect(ev.payload.orderId).toBe('A');
  });
});

describe('concurrent workers', () => {
  it('4 workers racing over 40 events: every event is claimed exactly once', async () => {
    for (let i = 0; i < 40; i++) await q.ingest(`evt_${i}`, 't', { orderId: `ORD-${i}` });
    const done = await Promise.all(['w1', 'w2', 'w3', 'w4'].map(drain));
    expect(done.reduce((a, b) => a + b, 0)).toBe(40);
    expect(await count('SELECT count(*)::int AS n FROM processing_attempts')).toBe(40);
    expect(await count('SELECT count(*)::int AS n FROM processed_orders')).toBe(40);
    expect(await count(`SELECT count(*)::int AS n FROM events WHERE status = 'succeeded' AND attempts = 1`)).toBe(40);
  });
});

describe('retries', () => {
  it('fail_then_succeed:2 succeeds on attempt 3', async () => {
    await q.ingest('evt_r', 't', { orderId: 'O', simulate: 'fail_then_succeed:2' });
    await drain('w1');
    const ev = await q.get('evt_r');
    expect(ev.status).toBe('succeeded');
    expect(ev.attempt_history.map((a: any) => a.result)).toEqual(['failed', 'failed', 'succeeded']);
  });

  it('always_fail stops at the cap; manual retry gives a fresh budget and attempt numbers keep increasing', async () => {
    await q.ingest('evt_f', 't', { orderId: 'O', simulate: 'always_fail' });
    await drain('w1');
    let ev = await q.get('evt_f');
    expect(ev.status).toBe('failed');
    expect(ev.attempts).toBe(3);
    expect(await drain('w1')).toBe(0); // nothing more to run

    expect(await q.manualRetry('evt_f')).toBe('ok');
    await drain('w1');
    ev = await q.get('evt_f');
    expect(ev.status).toBe('failed');
    expect(ev.attempt_history.map((a: any) => a.attempt_number)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await q.manualRetry('evt_ok_nonexistent')).toBe('not_found');
  });

  it('fail_then_succeed:N with N above the cap ends permanently failed; after manual retry it can then succeed', async () => {
    await q.ingest('evt_h', 't', { orderId: 'O', simulate: 'fail_then_succeed:4' });
    await drain('w1');
    expect((await q.get('evt_h')).status).toBe('failed'); // attempts 1..3 failed, cap hit
    await q.manualRetry('evt_h');
    await drain('w1');
    const ev = await q.get('evt_h');
    expect(ev.status).toBe('succeeded'); // attempt 4 fails, attempt 5 succeeds
    expect(ev.attempts).toBe(5);
  });

  it('malformed simulate fails permanently without burning retries', async () => {
    await q.ingest('evt_bad', 't', { orderId: 'O', simulate: 'banana' });
    await drain('w1');
    const ev = await q.get('evt_bad');
    expect(ev.status).toBe('failed');
    expect(ev.attempts).toBe(1);
  });
});

describe('crash recovery', () => {
  it('crash AFTER the business row was written: reclaim does not create a second row', async () => {
    await q.ingest('evt_c', 't', { orderId: 'ORD-C' });
    const a = await q.claim('workerA');
    expect(a).not.toBeNull();
    // worker A did the business action, then died before marking the event done:
    await pool.query(`INSERT INTO processed_orders (order_id, event_id) VALUES ('ORD-C', 'evt_c')`);
    expect(await q.claim('workerB')).toBeNull(); // lease still valid => nobody may steal it
    await expireLease('evt_c');

    await drain('workerB');
    expect(await count('SELECT count(*)::int AS n FROM processed_orders')).toBe(1);
    const ev = await q.get('evt_c');
    expect(ev.status).toBe('succeeded');
    expect(ev.attempt_history.map((x: any) => [x.worker_id, x.result])).toEqual([
      ['workerA', 'abandoned'],
      ['workerB', 'succeeded'],
    ]);
  });

  it('a stale worker is fenced off after its event was reclaimed', async () => {
    await q.ingest('evt_s', 't', { orderId: 'ORD-S' });
    const a = (await q.claim('workerA'))!;
    await expireLease('evt_s');
    const b = (await q.claim('workerB'))!;
    expect(b.attempt).toBe(2);

    expect(await q.heartbeat(a)).toBe(false);
    expect(await q.complete(a)).toBe(false); // stale: writes nothing
    expect((await q.fail(a, 'late')).ok).toBe(false);
    expect(await count('SELECT count(*)::int AS n FROM processed_orders')).toBe(0);

    expect(await q.complete(b)).toBe(true);
    expect(await count('SELECT count(*)::int AS n FROM processed_orders')).toBe(1);
  });

  it('crash on the final allowed attempt marks the event failed instead of running it again', async () => {
    await q.ingest('evt_l', 't', { orderId: 'O' });
    await pool.query(`UPDATE events SET attempt_limit = 1 WHERE event_id = 'evt_l'`);
    await q.claim('workerA');
    await expireLease('evt_l');
    expect(await q.claim('workerB')).toBeNull();
    const ev = await q.get('evt_l');
    expect(ev.status).toBe('failed');
    expect(ev.attempt_history[0].result).toBe('abandoned');
  });

  it('heartbeat keeps a slow job alive past the original lease', async () => {
    await q.ingest('evt_hb', 't', { orderId: 'O' });
    const a = (await q.claim('workerA'))!;
    await pool.query(`UPDATE events SET lease_expires_at = now() + interval '1 second' WHERE event_id = 'evt_hb'`);
    expect(await q.heartbeat(a)).toBe(true);
    expect(await q.claim('workerB')).toBeNull();
  });
});
