import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { CONFIG, Config, PG_POOL } from '../config';

export interface Claim {
  eventId: string;
  type: string;
  payload: Record<string, any>;
  attempt: number;     // attempt number of THIS claim; doubles as a fencing token
  workerId: string;
}

export interface IngestResult {
  duplicate: boolean;
  payloadMismatch: boolean;
}

@Injectable()
export class QueueService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(CONFIG) private readonly cfg: Config) {}

  /** Persist first, then caller acknowledges. Same eventId again => first one is kept. */
  async ingest(eventId: string, type: string, data: Record<string, any>): Promise<IngestResult> {
    const ins = await this.pool.query(
      `INSERT INTO events (event_id, type, payload, attempt_limit)
       VALUES ($1, $2, $3::jsonb, $4)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, type, JSON.stringify(data), this.cfg.maxAttempts],
    );
    if (ins.rowCount === 1) return { duplicate: false, payloadMismatch: false };
    const { rows } = await this.pool.query(
      `SELECT (type = $2 AND payload = $3::jsonb) AS same FROM events WHERE event_id = $1`,
      [eventId, type, JSON.stringify(data)],
    );
    return { duplicate: true, payloadMismatch: rows[0] ? !rows[0].same : false };
  }

  /**
   * Atomically claim one runnable event: either a due 'pending' one, or a 'processing' one whose
   * lease expired (its worker is presumed dead). FOR UPDATE SKIP LOCKED => two workers can never
   * claim the same row; they just skip to the next one.
   */
  async claim(workerId: string): Promise<Claim | null> {
    for (;;) {
      const r = await this.claimOnce(workerId);
      if (r !== 'exhausted') return r; // 'exhausted' = we finalised a dead event; look for another
    }
  }

  private async claimOnce(workerId: string): Promise<Claim | null | 'exhausted'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT event_id, type, payload, status, attempts, attempt_limit
           FROM events
          WHERE (status = 'pending' AND next_run_at <= now())
             OR (status = 'processing' AND lease_expires_at < now())
          ORDER BY next_run_at
          LIMIT 1
          FOR UPDATE SKIP LOCKED`,
      );
      if (rows.length === 0) {
        await client.query('COMMIT');
        return null;
      }
      const ev = rows[0];
      if (ev.status === 'processing') {
        // Previous worker died (or stalled) mid-attempt: close its attempt record.
        await client.query(
          `UPDATE processing_attempts
              SET finished_at = now(), result = 'abandoned', error = 'lease expired; worker presumed crashed'
            WHERE event_id = $1 AND attempt_number = $2 AND finished_at IS NULL`,
          [ev.event_id, ev.attempts],
        );
        if (ev.attempts >= ev.attempt_limit) {
          // Crashed on the last allowed attempt: don't run it again.
          await client.query(
            `UPDATE events SET status = 'failed', locked_by = NULL, lease_expires_at = NULL,
                    last_error = 'lease expired on final attempt; retry budget exhausted', updated_at = now()
              WHERE event_id = $1`,
            [ev.event_id],
          );
          await client.query('COMMIT');
          return 'exhausted';
        }
      }
      const attempt = ev.attempts + 1;
      await client.query(
        `UPDATE events
            SET status = 'processing', attempts = $2, locked_by = $3,
                lease_expires_at = now() + make_interval(secs => $4::double precision), updated_at = now()
          WHERE event_id = $1`,
        [ev.event_id, attempt, workerId, this.cfg.leaseSeconds],
      );
      await client.query(
        `INSERT INTO processing_attempts (event_id, attempt_number, worker_id) VALUES ($1, $2, $3)`,
        [ev.event_id, attempt, workerId],
      );
      await client.query('COMMIT');
      return { eventId: ev.event_id, type: ev.type, payload: ev.payload, attempt, workerId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Extend the lease. Returns false if we no longer own the claim. */
  async heartbeat(c: Claim): Promise<boolean> {
    const r = await this.pool.query(
      `UPDATE events SET lease_expires_at = now() + make_interval(secs => $4::double precision)
        WHERE event_id = $1 AND status = 'processing' AND locked_by = $2 AND attempts = $3`,
      [c.eventId, c.workerId, c.attempt, this.cfg.leaseSeconds],
    );
    return r.rowCount === 1;
  }

  /**
   * Business action + state change in ONE transaction, fenced on (locked_by, attempts).
   * A stale worker whose event was reclaimed gets `false` and writes nothing.
   */
  async complete(c: Claim): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (!(await this.lockOwned(client, c))) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        `INSERT INTO processed_orders (order_id, event_id) VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING`,
        [String(c.payload.orderId), c.eventId],
      );
      await client.query(
        `UPDATE events SET status = 'succeeded', locked_by = NULL, lease_expires_at = NULL,
                last_error = NULL, completed_at = now(), updated_at = now()
          WHERE event_id = $1`,
        [c.eventId],
      );
      await client.query(
        `UPDATE processing_attempts SET finished_at = now(), result = 'succeeded'
          WHERE event_id = $1 AND attempt_number = $2`,
        [c.eventId, c.attempt],
      );
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Record a failed attempt; schedule a retry with backoff, or mark permanently failed. */
  async fail(c: Claim, error: string, permanent = false): Promise<{ ok: boolean; willRetry: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const row = await this.lockOwned(client, c);
      if (!row) {
        await client.query('ROLLBACK');
        return { ok: false, willRetry: false };
      }
      const willRetry = !permanent && row.attempts < row.attempt_limit;
      await client.query(
        `UPDATE events
            SET status = $2, locked_by = NULL, lease_expires_at = NULL, last_error = $3,
                next_run_at = now() + make_interval(secs => $4::double precision / 1000.0), updated_at = now()
          WHERE event_id = $1`,
        [c.eventId, willRetry ? 'pending' : 'failed', error, willRetry ? this.backoffMs(c.attempt) : 0],
      );
      await client.query(
        `UPDATE processing_attempts SET finished_at = now(), result = 'failed', error = $3
          WHERE event_id = $1 AND attempt_number = $2`,
        [c.eventId, c.attempt, error],
      );
      await client.query('COMMIT');
      return { ok: true, willRetry };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Manual retry: fresh budget, attempt numbers keep increasing. */
  async manualRetry(eventId: string): Promise<'ok' | 'not_found' | 'not_failed'> {
    const r = await this.pool.query(
      `UPDATE events SET status = 'pending', attempt_limit = attempts + $2, next_run_at = now(), updated_at = now()
        WHERE event_id = $1 AND status = 'failed'`,
      [eventId, this.cfg.maxAttempts],
    );
    if (r.rowCount === 1) return 'ok';
    const e = await this.pool.query(`SELECT 1 FROM events WHERE event_id = $1`, [eventId]);
    return e.rowCount ? 'not_failed' : 'not_found';
  }

  async list(limit = 200) {
    const { rows } = await this.pool.query(
      `SELECT e.*,
              COALESCE((SELECT json_agg(a ORDER BY a.attempt_number)
                          FROM processing_attempts a WHERE a.event_id = e.event_id), '[]'::json) AS attempt_history,
              EXISTS (SELECT 1 FROM processed_orders p WHERE p.event_id = e.event_id) AS processed
         FROM events e ORDER BY e.received_at DESC LIMIT $1`,
      [limit],
    );
    const counts = await this.pool.query(`SELECT status, count(*)::int AS n FROM events GROUP BY status`);
    const po = await this.pool.query(`SELECT count(*)::int AS n FROM processed_orders`);
    return {
      counts: Object.fromEntries(counts.rows.map((r) => [r.status, r.n])),
      processedOrders: po.rows[0].n,
      events: rows,
    };
  }

  async get(eventId: string) {
    const { rows } = await this.pool.query(
      `SELECT e.*,
              COALESCE((SELECT json_agg(a ORDER BY a.attempt_number)
                          FROM processing_attempts a WHERE a.event_id = e.event_id), '[]'::json) AS attempt_history
         FROM events e WHERE e.event_id = $1`,
      [eventId],
    );
    return rows[0] ?? null;
  }

  // Row lock + ownership check (fencing).
  private async lockOwned(client: import('pg').PoolClient, c: Claim) {
    const { rows } = await client.query(
      `SELECT attempts, attempt_limit FROM events
        WHERE event_id = $1 AND status = 'processing' AND locked_by = $2 AND attempts = $3
        FOR UPDATE`,
      [c.eventId, c.workerId, c.attempt],
    );
    return rows[0] as { attempts: number; attempt_limit: number } | undefined;
  }

  private backoffMs(attempt: number): number {
    const exp = Math.min(this.cfg.backoffBaseMs * 2 ** Math.min(attempt - 1, 30), this.cfg.backoffMaxMs);
    return Math.round(exp * (0.75 + Math.random() * 0.25)); // jitter
  }
}
