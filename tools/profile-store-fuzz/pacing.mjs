import { setTimeout as delay } from 'node:timers/promises';

// Admit a small burst together so the contention check can still race on one ETag.
export function makePacer(rate, burst = 1) {
  let remaining = 0;
  let batchTime = 0;
  const batchSize = Math.min(burst, rate);
  return async () => {
    if (!rate) return;
    const now = performance.now();
    if (remaining === 0) {
      batchTime = Math.max(now, batchTime + (batchTime ? 1000 * batchSize / rate : 0));
      remaining = batchSize;
    }
    remaining--;
    const wait = batchTime - now;
    if (wait > 0) await delay(wait);
  };
}
