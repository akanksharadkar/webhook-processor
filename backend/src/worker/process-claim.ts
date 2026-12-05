import { Config } from '../config';
import { Claim, QueueService } from '../queue/queue.service';
import { PermanentError, Sleep, defaultSleep, runSimulation } from './simulate';

export type Outcome = 'succeeded' | 'retry' | 'failed' | 'lost';

/** Runs one claimed attempt with a lease heartbeat, then completes or fails it (fenced). */
export async function processClaim(
  q: QueueService,
  cfg: Config,
  claim: Claim,
  sleep: Sleep = defaultSleep,
): Promise<Outcome> {
  // Heartbeat keeps the lease alive for slow jobs; a dead worker stops heart-beating => lease expires.
  const hb = setInterval(() => q.heartbeat(claim).catch(() => undefined), (cfg.leaseSeconds * 1000) / 3);
  try {
    await runSimulation(claim.payload.simulate, claim.attempt, sleep);
    return (await q.complete(claim)) ? 'succeeded' : 'lost';
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      const r = await q.fail(claim, msg, err instanceof PermanentError);
      return !r.ok ? 'lost' : r.willRetry ? 'retry' : 'failed';
    } catch {
      return 'lost'; // DB trouble: lease will expire and someone else will pick it up
    }
  } finally {
    clearInterval(hb);
  }
}
