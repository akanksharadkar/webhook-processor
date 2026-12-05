export const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  event_id        text PRIMARY KEY,                -- webhook identity => duplicate protection #1
  type            text NOT NULL,
  payload         jsonb NOT NULL,                  -- the "data" object, first delivery wins
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','processing','succeeded','failed')),
  attempts        integer NOT NULL DEFAULT 0,      -- total attempts ever started (never reset)
  attempt_limit   integer NOT NULL,                -- attempts may run while attempts < attempt_limit
  next_run_at     timestamptz NOT NULL DEFAULT now(),
  locked_by       text,
  lease_expires_at timestamptz,
  last_error      text,
  received_at     timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz
);
CREATE INDEX IF NOT EXISTS events_received_idx ON events (received_at DESC);
CREATE INDEX IF NOT EXISTS events_pending_idx  ON events (next_run_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS events_lease_idx    ON events (lease_expires_at) WHERE status = 'processing';

-- The record of real work done. PRIMARY KEY(event_id) => duplicate protection #2 (last line of defence).
CREATE TABLE IF NOT EXISTS processed_orders (
  order_id     text NOT NULL,
  event_id     text PRIMARY KEY REFERENCES events(event_id),
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS processing_attempts (
  id             bigserial PRIMARY KEY,
  event_id       text NOT NULL REFERENCES events(event_id),
  attempt_number integer NOT NULL,
  worker_id      text NOT NULL,
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  result         text CHECK (result IN ('succeeded','failed','abandoned')),
  error          text,
  UNIQUE (event_id, attempt_number)
);
`;
