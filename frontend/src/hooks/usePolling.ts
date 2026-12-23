import { useEffect, useRef } from 'react';

/** The time limit a self-refreshing page gives each refresh request (BE-016). */
export const REFRESH_TIMEOUT_MS = 30_000;

// BE-016: a page that refreshes itself on a timer. The next refresh is planned only once the previous one has finished, so a slow or stalled
// server never collects a queue of requests in the browser. A hidden tab does not refresh; when it is shown again it refreshes once at once
// and then keeps its rhythm. `refresh` handles its own errors; a rejection here only ends that one refresh.
export function usePolling(refresh: () => Promise<unknown>, intervalMs: number, enabled: boolean): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let inFlight = false;
    let missedWhileHidden = false;
    const hidden = (): boolean => document.visibilityState === 'hidden';

    const schedule = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(tick, intervalMs);
    };
    const run = (): void => {
      inFlight = true;
      Promise.resolve()
        .then(() => refreshRef.current())
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
          if (!stopped) schedule();
        });
    };
    function tick(): void {
      timer = undefined;
      if (stopped) return;
      if (hidden()) {
        missedWhileHidden = true;
        return;
      }
      run();
    }
    const onVisibility = (): void => {
      if (stopped || hidden() || !missedWhileHidden || inFlight) return;
      missedWhileHidden = false;
      run();
    };

    document.addEventListener('visibilitychange', onVisibility);
    schedule();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs, enabled]);
}
