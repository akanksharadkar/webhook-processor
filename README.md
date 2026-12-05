# Reliable Webhook Processor

NestJS API + NestJS workers + Next.js ops page + PostgreSQL. TypeScript everywhere.

## Run

```bash
docker compose up --build        # postgres, api (:3001), 3 workers, web (:3000)
open http://localhost:3000       # operations page
./scripts/demo.sh all            # or: duplicate | temporary | permanent | parallel | crash | burst
docker compose --profile test run --rm tests   # integration tests (need the postgres service)
```
Tests can also run locally: `cd backend && npm i && DATABASE_URL=postgres://.../webhooks_test npm test`.
`db/init.sql` creates the `webhooks_test` database on the *first* start of the volume (`docker compose down -v` if you had an older volume).

Manual example:
```bash
curl -i -X POST localhost:3001/webhooks -H 'content-type: application/json' \
  -d '{"eventId":"evt_123","type":"order.created","data":{"orderId":"ORD-1001","customerId":"CUS-42","simulate":"fail_then_succeed:2"}}'
curl localhost:3001/events/evt_123            # state + attempt history
curl -X POST localhost:3001/events/evt_123/retry   # only for permanently failed events
```
Config (env, see `docker-compose.yml`): `MAX_ATTEMPTS`, `LEASE_SECONDS`, `BACKOFF_BASE_MS`, `BACKOFF_MAX_MS`, `POLL_MS`, `WORKER_CONCURRENCY`.

## Architecture

```
POST /webhooks ──► api ──INSERT ... ON CONFLICT DO NOTHING──► events (PostgreSQL) ◄── claim/complete/fail ── worker-1..3
                                                              processed_orders  ◄── written inside "complete"
                                                              processing_attempts
```
* **Postgres is the queue.** `events` holds state (`pending → processing → succeeded | failed`), `attempts`, `attempt_limit`, `next_run_at`, `locked_by`, `lease_expires_at`.
* **Ingest:** one `INSERT ... ON CONFLICT (event_id) DO NOTHING`, committed *before* `202`. Duplicates also get `202`; a duplicate with a different payload is logged and ignored (first wins).
* **Claim:** in one transaction, `SELECT ... WHERE (pending AND next_run_at <= now()) OR (processing AND lease expired) ... FOR UPDATE SKIP LOCKED LIMIT 1`, then set `processing`, `attempts+1`, lease, and insert an attempt row. Two workers can never get the same row.
* **Lease + heartbeat:** while running, the worker extends the lease every `LEASE_SECONDS/3`. A killed worker stops heart-beating, so the lease expires and any worker reclaims the event (its old attempt is marked `abandoned`).
* **Complete (fenced):** one transaction that locks the event row `WHERE locked_by = me AND attempts = my attempt`, inserts into `processed_orders ON CONFLICT (event_id) DO NOTHING`, marks the event `succeeded` and closes the attempt. If the event was reclaimed meanwhile the fence fails and *nothing* is written.
* **Fail:** same fence; either `pending` with exponential backoff + jitter, or `failed` once `attempts >= attempt_limit`.
* **Manual retry:** `failed → pending`, `attempt_limit = attempts + MAX_ATTEMPTS`. `attempts` is never reset.

## Libraries
* **NestJS** (required) with plain **`pg`** and hand-written SQL. The correctness of this system *is* the SQL (`SKIP LOCKED`, fencing, conflict clauses), so I kept it visible instead of behind an ORM or a queue library.
* **Jest + ts-jest** against a real Postgres: concurrency bugs don't show up on mocks.
* **Next.js 15** polling `/api/events` every 2 s (proxied to the API via `rewrites`, so no CORS).

## Correctness guarantees (and why)
| Guarantee | Why |
|---|---|
| One `events` row per `eventId`, even under simultaneous delivery | PK + `ON CONFLICT DO NOTHING`; the DB serialises the race |
| One `processed_orders` row per event | PK on `event_id` **and** it is written in the same transaction that marks the event done |
| No two workers process an event at once | `FOR UPDATE SKIP LOCKED` claim + lease; heartbeat keeps it valid for slow jobs |
| Crash at any point recovers | Lease expiry → reclaim. Crash *before* complete: nothing was committed, retry does the work. Crash *after* complete: event is already `succeeded`. Even a stray pre-existing `processed_orders` row is harmless (`ON CONFLICT DO NOTHING`; tested) |
| A zombie worker can't corrupt state | Fencing on `(locked_by, attempts)`; it also can't resurrect an event that was reclaimed |
| Retries are bounded | `attempt_limit`; also enforced when a worker dies on the *last* allowed attempt (event goes `failed`, not run again) |
| `simulate` contract for awkward values | `fail_then_succeed:N` is by attempt number, so N above the cap simply ends `failed` (and succeeds after enough manual retries). `slow:N` longer than the lease is fine because of the heartbeat. Malformed values fail permanently without retries |

## Known limitations
* **The business action and the DB state share one transaction only because `processed_orders` is in the same database.** If the real action were an external call (payment, email), this design gives at-least-once delivery; you'd need an idempotency key on that call.
* **A worker that is alive but cannot reach Postgres for longer than `LEASE_SECONDS`** loses its lease; another worker will reclaim and run the (here: simulated) work again. The fence prevents double *recording*, not double *execution*. Likewise a worker frozen (GC pause, SIGSTOP) past the lease.
* **Reclaim latency:** a crashed event waits up to `LEASE_SECONDS` (+ poll interval) before recovery. Short leases recover faster but make false reclaims more likely under DB stalls.
* **Polling, not push:** idle workers query every `POLL_MS`. Fine for this scale; wasteful at large scale (`LISTEN/NOTIFY` would fix it).
* **Ordering is not guaranteed** (`ORDER BY next_run_at`, retries reorder). No per-customer ordering.
* **Duplicate with a different payload is only logged**, not stored/visible in the UI.
* **`processing` events whose lease expired but who the worker still completes** (before anyone reclaims) are accepted as success; I consider this correct, but it means a lease-expiry timestamp alone isn't proof the work didn't finish.
* The ops page shows the latest 200 events, no pagination/filtering. Migrations are a single idempotent `CREATE IF NOT EXISTS` script, not versioned. Lockfiles are committed, but the Dockerfiles run `npm install` and copy only `package.json`, so Docker builds do not use them (switching to `npm ci` would make builds reproducible). Worker SIGTERM shutdown waits for in-flight events, so `docker stop` on a long `slow:N` job may be killed after Docker's grace period and recovered by lease expiry.

## Decisions (where the brief was open)
* **Postgres queue instead of Redis:** one system to run, and the "business row + state change" atomicity comes free. Trade-off: lower throughput ceiling and polling.
* **`attempt_limit` column instead of resetting counters:** gives "fresh budget, attempt numbers keep increasing" with a single integer.
* **`attempts` doubles as the fencing token**, no separate version column.
* **Validation at ingest:** `eventId`, `type`, `data.orderId` must be non-empty (400 otherwise). `simulate` is *not* validated there; a bad value becomes a permanently failed event, visible in the UI.
* **`fail_then_succeed:N` counts attempt numbers across manual retries** (literal reading of "by attempt number").
* **3 worker containers × 2 loops** (brief asks for ≥2 containers); `docker kill` on one still leaves others to recover.

## What I'd do next
1. **Idempotency for real external side-effects** (outbox / idempotency keys): biggest correctness gap if the action isn't a local DB write.
2. **Stress/chaos test** in CI: random kills + DB restarts, asserting the invariants (1 row per event, all events terminal).
3. **Metrics and alerting** (queue depth, oldest pending age, reclaim count): you can't operate what you can't see.
4. **`LISTEN/NOTIFY`, batching claims, retention/archival** for scale.
5. **Versioned migrations, pagination/filtering on the ops page, payload-mismatch audit trail.**
