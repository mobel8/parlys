/** Wait between network attempts without delaying cancellation or leaking listeners. */
export function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.min(2_147_483_647, Math.max(0, ms)));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Honour standard Retry-After (seconds or HTTP date) and Groq's body hint. */
export function retryDelay(baseMs: number, response: Response, body: string): number {
  let delay = baseMs;
  const header = response.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    const value = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
    if (Number.isFinite(value)) delay = Math.max(delay, value);
  }
  const hint = body.match(/try again in ([0-9]+(?:\.[0-9]+)?)s/i);
  if (hint) {
    const value = Number(hint[1]) * 1000;
    if (Number.isFinite(value)) delay = Math.max(delay, value);
  }
  return Math.ceil(delay);
}
