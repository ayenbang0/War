/**
 * A steady tick clock that survives a background tab.
 *
 * The battle normally steps the lockstep session from requestAnimationFrame,
 * which browsers stop entirely in a hidden tab -- and page timers there are
 * throttled to once a second or worse. A hidden peer then stops sending its
 * orders batches and the opponent's barrier stalls forever. A dedicated Web
 * Worker's timers are not throttled like the page's, so the worker below
 * runs a plain setInterval and posts a message per tick; the page's handler
 * runs `tick()`. Messages from a worker still reach a hidden page promptly
 * (the page's event loop keeps running; only rAF and page timers are
 * clamped), which is what makes this work.
 *
 * The worker is built from a Blob URL, so there is no extra file to bundle
 * or deploy. Where Worker is missing (Node, the headless tests) or refuses
 * to start (a CSP without `worker-src blob:`), it falls back to the page's
 * own setInterval -- correct, just throttled in a background tab.
 *
 * This lives in net/, not sim/: it is wall-clock time, which the sim never
 * sees. It only decides WHEN the caller tries to step; the session's barrier
 * still decides whether a tick may run.
 */

/** The sim's fixed rate. */
export const DEFAULT_TICK_HZ = 20;

/** Which clock a ticker ended up on (for diagnostics and tests). */
export type TickerKind = "worker" | "interval";

/**
 * A running ticker: call it to stop. `kind` says which clock it started on (a
 * worker that later fails to load hands over to the page clock silently).
 */
export interface Ticker {
  (): void;
  readonly kind: TickerKind;
}

/** The worker's whole program: start an interval on "start", stop on "stop". */
const WORKER_SOURCE = `
let id = null;
self.onmessage = (e) => {
  const d = e.data || {};
  if (id !== null) { clearInterval(id); id = null; }
  if (d.cmd === "start") id = setInterval(() => self.postMessage(0), d.ms);
};
`;

/**
 * Call `tick` about `hz` times a second until the returned function is
 * called. Ticks never overlap (each runs to completion on the page's thread)
 * and a throwing tick is logged without stopping the clock.
 *
 * @param tick - Called once per period. Keep it short: step the session while
 *   it can advance, nothing more.
 * @param hz - Ticks per second; default 20, must be > 0.
 * @returns A stop function (idempotent) carrying `kind`.
 */
export function startTicker(tick: () => void, hz: number = DEFAULT_TICK_HZ): Ticker {
  if (!(hz > 0) || !Number.isFinite(hz)) {
    throw new Error("startTicker: hz must be a positive number, got " + hz);
  }
  const ms = 1000 / hz;
  let stopped = false;
  let interval: ReturnType<typeof setInterval> | null = null;
  const run = (): void => {
    if (stopped) return;
    try {
      tick();
    } catch (error) {
      console.error("ticker: tick threw:", error);
    }
  };
  const fallBack = (): void => {
    if (!stopped && interval === null) interval = setInterval(run, ms);
  };
  // A worker that fails to load after construction (a CSP blocking blob
  // workers can surface as an error event, not a throw) hands over to the
  // page clock rather than leaving the match without a clock.
  const worker = startWorker(ms, run, fallBack);
  if (worker === null) fallBack();
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (interval !== null) clearInterval(interval);
    worker?.terminate();
  };
  return Object.assign(stop, { kind: worker !== null ? ("worker" as const) : ("interval" as const) });
}

/** Spawn the interval worker, or null where workers (or blob workers) are unavailable. */
function startWorker(ms: number, run: () => void, onFail: () => void): Worker | null {
  if (typeof Worker === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined") {
    return null;
  }
  let url: string | null = null;
  try {
    url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
    const worker = new Worker(url);
    const blobUrl = url;
    let revoked = false;
    worker.onmessage = () => {
      // The first tick proves the script loaded: only now is the blob safe
      // to release (revoking straight after construction races the fetch in
      // some engines).
      if (!revoked) {
        revoked = true;
        URL.revokeObjectURL(blobUrl);
      }
      run();
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      worker.terminate();
      if (!revoked) {
        revoked = true;
        URL.revokeObjectURL(blobUrl);
      }
      onFail();
    };
    worker.postMessage({ cmd: "start", ms });
    return worker;
  } catch {
    if (url !== null) URL.revokeObjectURL(url);
    return null;
  }
}
