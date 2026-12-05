'use client';
import { useCallback, useEffect, useState } from 'react';

interface Attempt {
  attempt_number: number; worker_id: string; started_at: string;
  finished_at: string | null; result: string | null; error: string | null;
}
interface EventRow {
  event_id: string; type: string; status: string; attempts: number; attempt_limit: number;
  last_error: string | null; locked_by: string | null; received_at: string; next_run_at: string;
  processed: boolean; attempt_history: Attempt[];
}
interface Payload { counts: Record<string, number>; processedOrders: number; events: EventRow[] }

const colors: Record<string, string> = { pending: '#b58900', processing: '#268bd2', succeeded: '#2a9d4a', failed: '#d33' };
const t = (s: string | null) => (s ? new Date(s).toLocaleTimeString() : '-');

export default function Page() {
  const [data, setData] = useState<Payload | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/events?limit=200', { cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setData(await r.json());
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 2000);
    return () => clearInterval(id);
  }, [load]);

  const retry = async (id: string) => {
    await fetch(`/api/events/${encodeURIComponent(id)}/retry`, { method: 'POST' });
    load();
  };

  return (
    <main>
      <h1>Webhook operations</h1>
      {err && <p style={{ color: '#d33' }}>Cannot reach API: {err}</p>}
      {data && (
        <>
          <p>
            {['pending', 'processing', 'succeeded', 'failed'].map((s) => (
              <span key={s} style={{ marginRight: 16, color: colors[s] }}>{s}: <b>{data.counts[s] ?? 0}</b></span>
            ))}
            | processed_orders rows: <b>{data.processedOrders}</b> (latest 200 events shown, refreshes every 2s)
          </p>
          <table cellPadding={6} style={{ borderCollapse: 'collapse', width: '100%' }}>
            <thead>
              <tr style={{ textAlign: 'left', borderBottom: '2px solid #ccc' }}>
                <th>Event</th><th>Type</th><th>State</th><th>Attempts</th><th>Worker</th><th>Received</th><th>Last error</th><th>History</th><th />
              </tr>
            </thead>
            <tbody>
              {data.events.map((e) => (
                <tr key={e.event_id} style={{ borderBottom: '1px solid #eee', verticalAlign: 'top' }}>
                  <td><code>{e.event_id}</code></td>
                  <td>{e.type}</td>
                  <td style={{ color: colors[e.status], fontWeight: 600 }}>
                    {e.status}{e.status === 'pending' && e.attempts > 0 ? ` (retry at ${t(e.next_run_at)})` : ''}
                  </td>
                  <td>{e.attempts} / budget {e.attempt_limit}</td>
                  <td>{e.locked_by ?? '-'}</td>
                  <td>{t(e.received_at)}</td>
                  <td style={{ color: '#d33', maxWidth: 260 }}>{e.last_error ?? ''}</td>
                  <td>
                    <details>
                      <summary>{e.attempt_history.length} attempt(s)</summary>
                      <table cellPadding={3} style={{ fontSize: 12 }}>
                        <tbody>
                          {e.attempt_history.map((a) => (
                            <tr key={a.attempt_number}>
                              <td>#{a.attempt_number}</td><td>{a.worker_id}</td>
                              <td>{t(a.started_at)}→{t(a.finished_at)}</td>
                              <td>{a.result ?? 'running'}</td><td style={{ color: '#d33' }}>{a.error ?? ''}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </details>
                  </td>
                  <td>{e.status === 'failed' && <button onClick={() => retry(e.event_id)}>Retry</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </main>
  );
}
