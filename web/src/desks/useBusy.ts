import { useCallback, useRef, useState } from "react";

/** One press, one request: while the work runs the button says so, and a second press does nothing. */
export function useBusy() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const go = useCallback(async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
    if (running.current) return undefined;
    running.current = true;
    setBusy(true);
    try {
      return await work();
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);
  return [busy, go] as const;
}
