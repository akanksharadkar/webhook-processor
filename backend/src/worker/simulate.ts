/** Thrown for input that can never succeed (malformed `simulate`): no point retrying. */
export class PermanentError extends Error {}

export type Sleep = (ms: number) => Promise<void>;

// setTimeout overflows (fires immediately) above 2^31-1 ms, so sleep in chunks.
export const defaultSleep: Sleep = async (ms) => {
  let remaining = ms;
  while (remaining > 0) {
    const step = Math.min(remaining, 60_000);
    await new Promise((r) => setTimeout(r, step));
    remaining -= step;
  }
};

/**
 * ok (default)           -> succeeds
 * fail_then_succeed:N    -> fails while attemptNumber <= N (attempt numbers never reset, even after manual retry)
 * always_fail            -> always fails
 * slow:N                 -> sleeps N seconds, then succeeds
 * anything else          -> PermanentError
 */
export async function runSimulation(simulate: unknown, attempt: number, sleep: Sleep = defaultSleep): Promise<void> {
  if (simulate === undefined || simulate === null || simulate === 'ok') return;
  if (typeof simulate !== 'string') throw new PermanentError(`invalid simulate value: ${JSON.stringify(simulate)}`);
  if (simulate === 'always_fail') throw new Error('simulated failure (always_fail)');

  let m = /^fail_then_succeed:(\d+)$/.exec(simulate);
  if (m) {
    const n = Number(m[1]);
    if (attempt <= n) throw new Error(`simulated failure (attempt ${attempt} of first ${n})`);
    return;
  }
  m = /^slow:(\d+(?:\.\d+)?)$/.exec(simulate);
  if (m) {
    await sleep(Number(m[1]) * 1000);
    return;
  }
  throw new PermanentError(`unknown simulate value: ${simulate}`);
}
