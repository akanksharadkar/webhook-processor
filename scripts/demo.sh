#!/usr/bin/env bash
# Demo scenarios. Usage: ./scripts/demo.sh <duplicate|temporary|permanent|parallel|crash|burst|retry|all>
# Needs: curl, docker compose, stack running (docker compose up -d).
set -euo pipefail
API=${API:-http://localhost:3001}
sql() { docker compose exec -T postgres psql -U postgres -d webhooks -c "$1"; }
sqlq() { docker compose exec -T postgres psql -U postgres -d webhooks -Atc "$1"; }
RUN=$(date +%s)   # makes event ids unique per run
post() { curl -s -o /dev/null -w "%{http_code} " -X POST "$API/webhooks" -H 'content-type: application/json' -d "$1"; }
ev() { echo "{\"eventId\":\"$1\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-$1\",\"customerId\":\"CUS-42\",\"simulate\":\"$2\"}}"; }
wait_terminal() { # $1 = LIKE pattern
  until [ "$(sqlq "select count(*) from events where event_id like '$1' and status in ('pending','processing')")" = "0" ]; do sleep 1; done
}

duplicate() {
  echo "== Duplicate: same eventId x20, fired simultaneously (with a differing payload mixed in)"
  local id="dup-$RUN"
  for i in $(seq 1 20); do
    if [ $((i % 5)) -eq 0 ]; then post "$(ev $id ok | sed 's/CUS-42/CUS-OTHER/')" & else post "$(ev $id ok)" & fi
  done; wait; echo
  wait_terminal "$id"
  sql "select count(*) as processed_rows from processed_orders where event_id='$id'"
  sql "select event_id, status, attempts, payload->>'customerId' as first_payload_customer from events where event_id='$id'"
}
temporary() {
  echo "== Temporary failure: fails attempts 1-2, succeeds on 3"
  local id="tmp-$RUN"; post "$(ev $id fail_then_succeed:2)"; echo; wait_terminal "$id"
  sql "select attempt_number, worker_id, result, error from processing_attempts where event_id='$id' order by 1"
}
permanent() {
  echo "== Permanent failure: always_fail, MAX_ATTEMPTS=5 then stops"
  local id="perm-$RUN"; post "$(ev $id always_fail)"; echo; wait_terminal "$id"; sleep 3
  sql "select event_id, status, attempts, attempt_limit, last_error from events where event_id='$id'"
  sql "select attempt_number, result from processing_attempts where event_id='$id' order by 1"
  echo "== Manual retry (budget +5, attempt numbers continue 6..10)"
  curl -s -X POST "$API/events/$id/retry"; echo; sleep 2; wait_terminal "$id"
  sql "select attempt_number, result from processing_attempts where event_id='$id' order by 1"
}
parallel() {
  echo "== Parallel: 6 events x slow:8 across 3 workers (2 loops each)"
  for i in $(seq 1 6); do post "$(ev par-$RUN-$i slow:8)"; done; echo; wait_terminal "par-$RUN-%"
  sql "select event_id, worker_id, started_at::time(2) as started, finished_at::time(2) as finished from processing_attempts where event_id like 'par-$RUN-%' order by started_at"
  echo "(overlapping start/finish windows on different worker ids = concurrent processing)"
}
crash() {
  echo "== Crash: slow:40 event, docker kill the worker that claimed it (lease is 15s)"
  local id="crash-$RUN"; post "$(ev $id slow:40)"; echo
  until [ "$(sqlq "select status from events where event_id='$id'")" = "processing" ]; do sleep 0.5; done
  local who; who=$(sqlq "select locked_by from events where event_id='$id'"); local cid=${who%%#*}
  echo "claimed by $who -> docker kill $cid"; docker kill "$cid" >/dev/null
  wait_terminal "$id"
  sql "select attempt_number, worker_id, result, error from processing_attempts where event_id='$id' order by 1"
  sql "select count(*) as processed_rows from processed_orders where event_id='$id'"
  docker compose up -d >/dev/null 2>&1 || true   # restart the killed worker
}
burst() {
  echo "== Burst: 500 events at once (mixed simulate values)"
  local sims=(ok ok ok fail_then_succeed:1 slow:1 always_fail)
  local t0=$SECONDS
  for i in $(seq 1 500); do post "$(ev burst-$RUN-$i ${sims[$((i % 6))]})" > /dev/null & if [ $((i % 100)) -eq 0 ]; then wait; fi; done; wait
  echo "all 500 accepted in $((SECONDS - t0))s"
  wait_terminal "burst-$RUN-%"
  sql "select status, count(*) from events where event_id like 'burst-$RUN-%' group by 1 order by 1"
  sql "select count(*) as processed_rows, count(distinct event_id) as distinct_events from processed_orders where event_id like 'burst-$RUN-%'"
}

case "${1:-all}" in
  duplicate) duplicate;; temporary) temporary;; permanent) permanent;; parallel) parallel;;
  crash) crash;; burst) burst;;
  all) duplicate; temporary; permanent; parallel; crash; burst;;
  *) echo "unknown scenario"; exit 1;;
esac
